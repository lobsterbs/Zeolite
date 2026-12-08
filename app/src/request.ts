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
import { decideTransport, isCdnCgiUrl, planJsServeOutcome, planResponseTransit, reasonOf, sniffsAsHtml, transitRecord, relayRecord, wispRecord, DOC_DESTS, JS_TRANSFORM_DESTS, rewriteRequiredDest, isChallengeMitigated, originOf, relabelChallengeZone, spliceChallengeFirewall, CHALLENGE_ZONE_PATCH_CAP, type TransitDecision } from "./transit";
import { loadPolicy, behaviorMatch, transportMatch, type CompiledPolicy } from "./policy";
import { relayAvailable, relayFetch, requestRelayReRegister } from "./relayfetch";
import { boundedBody, cssRewriteStream, isCss, isHtml, isJs, originPinningRelaxed, passthroughStream, rawFrom, recaptchaReleaseScript, rewriteJsBody, rewriteStream, scriptPinsOrigins, workerPrelude, type BoundedBody } from "./transform";
import { ruleFor, siteRules } from "./siteconfig";
import { applyOnRequest, applyOnResponse } from "./plugins";
import { applyRules, loadRules, siteUaFor, type GhosteryRedirect, type ResourceType } from "./rules";
import { makePrefetchSink, type PrefetchSink } from "./prefetch";
import { ghosteryLoadInProgress } from "./ghostery";
import { ghosteryCosmeticsForDocument } from "./cosmetics";
import { runRequestInterception, runResponseInterception, BODY_LIMIT, type InterceptKind } from "./intercept";
import { DIAG, classifyStageFailure, captureErrorBodyPrefix, redactSecrets, recordUpstreamEmptyAccepted, recordUpstreamStatus, type DiagStage } from "./diag";
import { navLoopBlocked, navLoopBreakHtml, recordNavigation } from "./navloop";
import { recordChallengeServe, type ChallengeProvider } from "./challengeloop";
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
import { bscframeDoc, siteToken, vPath as hostlessPath } from "./pageload";
import { GUEST_FETCH_BODY_MAX, guestDispatchFetchForUrl, guestWireClients, guestWireFetch } from "./kernel/guests/executor";

import { altConfigured, altEndpoint, altRegister, altWispFetch, canReplayAfterFailure, wispTransport } from "./transport";
import { normalizeWispUrl, primaryWispOverrideValue, setPrimaryWispOverride } from "./config";
import { raceBoot } from "./lifecycle";



import {PROXY_INJECTED_HEADERS, acceptLanguageValue, applyAcceptedChUa, applyChUa, applyGlifFlowHeader, navigationAccept, noteUpstreamAcceptCh, secFetchHeaders, virtualOriginHeaders, virtualRefererFallback} from "./origin";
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
import { bodyCaptureEnabled, coiEnabled, destUpgraded, getFpProfile, getFpWorkerScript, httpExemptAdd, httpExemptHas, isHttpsUpgrade, navHandlesEnabled, adaptiveTransitEnabled, pushDocCookieView, queryRoutesEnabled, reloadBypassArmed, recordRealmOrigin, setAdaptiveTransit, setCoi, setHttpsUpgrade, setNavHandles, setQueryRoutes, setReloadBypass, setRouteKey, siteDisabled, replayBodyCapBytes, siteProfileFor, spoolUploadsEnabled, setStrictOpacity, strictOpacityEnabled, VCTX, armVctxPending, awaitVctxPending, settleVctxPending, VCTX_PENDING_BUDGET_MS, ZEOLITE_BASE_VERSION, ZEOLITE_VERSION } from "./swstate";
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
  // #745 pin 285: cancelled is set when the page-facing stream is cancelled (abort or navigation teardown).
  // A pending pull then resolves done and the old code called controller.close() inside the read-try;
  // close() throws on a cancelled stream, so the catch reported a close() TypeError as an upstream
  // mid-stream error and masked the real story (live: activate.json, 9ms after its 200).
  let cancelled = false;
  const stream = new ReadableStream({
    async pull(controller) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
          const deadline = seenByte ? postFirstMs : ms;
          timer = setTimeout(() => reject(new Error("body stall: no bytes for " + deadline + "ms")), deadline);
          reader.read().then(resolve, reject);
        });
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
            : cancelled
              ? "page cancelled the response body (abort or navigation teardown); upstream read then ended (#745 unmask)"
              : "upstream body errored mid-stream (surfaces through the body stall wrapper)",
          technicalReason: String(err),
          url,
        });
        try {
          await reader.cancel();
        } catch {
          /* already gone */
        }
        try {
          controller.error(err);
        } catch {
          /* already cancelled */
        }
        return;
      }
      clearTimeout(timer);
      // close()/enqueue() stay OUT of the read-catch: a throw here only means the page-facing
      // stream was already cancelled or errored; reporting it as an upstream error masks the cause.
      if (chunk.done) {
        try {
          controller.close();
        } catch {
          /* page-side cancel */
        }
        return;
      }
      seenByte = true;
      try {
        controller.enqueue(chunk.value);
      } catch {
        /* page-side cancel */
      }
    },
    cancel() {
      cancelled = true;
      DIAG.emit({
        traceId,
        requestId: traceId,
        category: "TRANSPORT",
        cause: "proxy",
        severity: "info",
        stage: "UPSTREAM_RESPONSE",
        message: "page cancelled the response body (abort or navigation teardown) (#745 unmask)",
        url,
      });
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

/* Exported for the prel subframe-navigation regression test only. */
export function setVbaseForTest(clientId: string, vbase: string): void {
  rememberVbase(clientId, "", vbase);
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
/* #820: each client (tab/jar binding) gets 1/ZL_CLIENT_SHARE of a
   bucket's byte budget on top of the global LRU bounds, so one hot
   client cannot evict another client's warm fleet. */
const ZL_CLIENT_SHARE = 4;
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
/* #820: the storing client rides the usage row (optional: rows written
   before this lane and rebuilt from entry headers carry none). */
type PageCacheUsage = { bytes: number; lastUsed: number; client?: string };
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
  const usage = value as { bytes?: unknown; lastUsed?: unknown; client?: unknown };
  return typeof usage.bytes === "number" && Number.isSafeInteger(usage.bytes) &&
    usage.bytes >= 0 && usage.bytes <= storeMax &&
    typeof usage.lastUsed === "number" && Number.isFinite(usage.lastUsed) && usage.lastUsed >= 0 &&
    (usage.client === undefined || typeof usage.client === "string");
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

async function reservePageCacheSpace(req: Request, cache: Cache, index: Cache | null, fields: string[], bytes: number, bk: ZlBucket, clientId?: string): Promise<boolean> {
  return withPageCacheMutation(async () => {
    if (pageCacheDisabled) return false;
    const keys = await cache.keys();
    const rows = await Promise.all(keys.map(async (key) => ({ key, ...(await pageCacheUsageFor(key, cache, index, bk)) })));
    const identity = pageCacheIdentity(req, fields, bk);
    const candidates = rows.filter((row) => row.identity !== identity)
      .sort((a, b) => a.usage.lastUsed - b.usage.lastUsed || a.key.url.localeCompare(b.key.url));
    const evict = async (victim: (typeof candidates)[number]): Promise<boolean> => {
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
      const at = candidates.indexOf(victim);
      if (at >= 0) candidates.splice(at, 1);
      return true;
    };
    /* #820: per-client byte budget first - evict the storing client's
       own LRU rows until the new entry fits its share of the bucket;
       other clients' rows are untouched by this pass. */
    if (clientId) {
      const clientCap = Math.ceil(bk.totalMax / ZL_CLIENT_SHARE);
      const own = candidates.filter((row) => row.usage.client === clientId)
        .sort((a, b) => a.usage.lastUsed - b.usage.lastUsed || a.key.url.localeCompare(b.key.url));
      let clientBytes = own.reduce((total, row) => total + row.usage.bytes, 0);
      while (clientBytes + bytes > clientCap && own.length) {
        const victim = own.shift()!;
        if (!(await evict(victim))) return false;
        clientBytes -= victim.usage.bytes;
      }
    }
    let count = candidates.length;
    let totalBytes = pageCacheReservedBytes + bytes + candidates.reduce((total, row) => total + row.usage.bytes, 0);
    while (count + 1 > bk.limit || totalBytes > bk.totalMax) {
      const victim = candidates.shift();
      if (!victim) return false;
      if (!(await evict(victim))) return false;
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
    (JS_TRANSFORM_DESTS.has(req.destination) && isJs(hit, req.destination))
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
    if (isHtml(hit) || isCss(hit) || isJs(hit, req.destination)) return null;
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

/** #714 suspect B: a page-computed query param (e.g. batchexecute
    source-path=) can carry the committed engine route path (/j/<token>)
    because the bare location read behind it is LegacyUnforgeable. Any
    query param whose decoded value equals the initiator's committed
    route path is rewritten to the initiator's virtual path. Fail-closed:
    returns dest unchanged when anything does not decode. */
export function virtualizeCommittedPathInSearch(dest: string, committedUrl?: string, virtualDest?: string): string {
  if (!committedUrl || !virtualDest) return dest;
  let iu: URL;
  try { iu = new URL(committedUrl); } catch {
    try { iu = new URL(committedUrl, self.location.origin); } catch { return dest; }
  }
  const committed = iu.pathname;
  /* The committed route must decode (it is a real engine route); the
     virtual path comes from the resolved virtual initiator, which names
     the page's real path even when the raw client URL is the pane root. */
  if (!decodeClientUrl(iu)) return dest;
  let vPath: string;
  try { vPath = new URL(virtualDest).pathname; } catch { return dest; }
  if (vPath === committed) return dest;
  const qi = dest.indexOf("?");
  if (qi < 0) return dest;
  const sp = new URLSearchParams(dest.slice(qi + 1));
  let changed = false;
  sp.forEach((v, k) => {
    let dv: string;
    try { dv = decodeURIComponent(v); } catch { return; }
    if (dv === committed) { sp.set(k, vPath); changed = true; }
  });
  return changed ? dest.slice(0, qi + 1) + sp.toString() : dest;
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
    if (!(await reservePageCacheSpace(req, cache, index, fields, reserveBytes, bk, clientId))) return null;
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
    await writePageCacheUsage(req, index, fields, { bytes: bodyBytes, lastUsed: Date.now(), ...(clientId ? { client: clientId } : {}) }, bk);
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
    authorized (default-on; zl:config spoolUploads is the opt-out),
    the body is staged to the bounded OPFS spool instead of memory -
    spoolUnavailable before the first byte keeps the documented
    one-shot/memory paths with an explicit DIAG event. */
export async function replayableInit(
  init: { method: string; headers: Headers; body?: BodyInit | null; signal?: AbortSignal },
  opts: {
    relayPossible?: boolean;
    relayFilePossible?: boolean;
    hopReplay?: boolean;
    spoolAuthorized?: boolean;
    traceId?: string;
  } = {},
): Promise<{ method: string; headers: Headers; body?: BodyInit | null; signal?: AbortSignal; spool?: SpoolHandle }> {
  const body = init.body;
  if (body == null || typeof (body as ReadableStream).getReader !== "function") return init;
  /* #556 relay follow-up: the hop chain replays a spooled File on
     every hop, and a relay-routed request hands the File to the
     embedder across the port (structured clone). The gates differ
     per call site: an announced over-cap body spools upfront for
     hop OR relay (the announced length already exceeds the memory
     cap), an unannounced body spools upfront only for the hop
     chain - a relay body keeps the memory-buffer fast path and
     hands the live reader to the spool only on overflow. A
     wisp-routed request never spools: the wasm artifact carries
     strings/ArrayBuffers and transport-body.ts bounds its own
     materialized copy, so the memory paths keep serving it. */
  const hopSpoolable = opts.spoolAuthorized === true && opts.hopReplay === true;
  const relaySpoolable = opts.spoolAuthorized === true && opts.relayFilePossible === true;
  const trySpool = async (eligible: boolean): Promise<SpoolHandle | null> => {
    if (!eligible) return null;
    try {
      return await spoolBody(body as ReadableStream<Uint8Array>);
    } catch (err) {
      if (err instanceof SpoolUnavailableError) {
        /* Storage never opened: the stream is intact and the
           documented one-shot behavior keeps the request honest. */
        DIAG.emit({
          category: "TRANSPORT",
          severity: "warning",
          message: "replay spool unavailable; keeping the documented one-shot streaming for this body",
        });
        return null;
      }
      /* Mid-spool failure: part of the stream is consumed, so the
         body can never leave intact - fail the request honestly
         instead of serving a truncated upload. */
      throw err;
    }
  };
  const clRaw = init.headers?.get("content-length") ?? "";
  if (/^\d+$/.test(clRaw)) {
    if (Number(clRaw) > replayBodyCap()) {
      /* #556: the hop chain (and, since the relay follow-up, a
         relay-routed request) replays an over-cap streamed body
         through the OPFS spool (default-on; zl:config spoolUploads
         false opts out) instead of surfacing the redirect to the
         page. */
      const spool = await trySpool(hopSpoolable || relaySpoolable);
      if (spool) {
        /* The announced length is replaced by the spooled truth,
           never the page's claim: the File carries what actually
           arrived. */
        init.headers.set("content-length", String(spool.bytes));
        return { ...init, body: spool.file, spool };
      }
      /* Huge announced upload: buffer-free one-shot streaming, the
         retry cannot replay it anyway. Counted, not silent. */
      replayCapTripCount++;
      DIAG.emit({
        category: "TRANSPORT",
        severity: "info",
        message: "announced body over the replay cap: streaming one-shot, no transport retry for this request",
      });
      return init;
    }
  } else if (!opts.relayPossible && !opts.hopReplay) {
    return init;
  }
  /* #745: an unannounced body with a live replay path buffers in
     memory below (bounded by the same replay cap) and hands over to
     the OPFS spool only on cap overflow via spoolFromReader. The old
     upfront spool put EVERY streamed POST behind an OPFS
     open/write/close; a wedged OPFS on the content origin stalled the
     dispatch with no ring row while the page's boot watchdog reloaded
     the document in a loop (the x.com activate.json reload spam). */
  const reader = (body as ReadableStream<Uint8Array>).getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > replayBodyCap()) {
      /* #556 relay follow-up: on a spool-eligible request the
         overflow hands the live reader plus every buffered prefix
         chunk (the overflowing one included) to the OPFS spool - the
         same cap/budget accounting as stream bytes - so the relay
         carries the File instead of the request dying at the memory
         cap, and no content-length is invented for it (the spooled
         truth speaks on the wire). The spool refused or is over its
         own cap: the stream is consumed, so the honest error strand
         stands exactly as before. */
      if (hopSpoolable || relaySpoolable) {
        try {
          const spool = await spoolFromReader(reader, { prefix: [...parts, value] });
          return { ...init, body: spool.file, spool };
        } catch (err) {
          if (!(err instanceof SpoolUnavailableError)) throw err;
        }
      }
      replayCapTripCount++;
      DIAG.emit({
        category: "TRANSPORT",
        severity: "warning",
        message: "request body exceeds the replay buffer cap; serving the honest error strand",
      });
      try {
        await reader.cancel();
      } catch {
        /* the stream is already gone */
      }
      throw new Error("zeolite: request body exceeds the replay buffer cap");
    }
    parts.push(value);
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const part of parts) {
    buf.set(part, off);
    off += part.byteLength;
  }
  /* #745: the buffered truth speaks on the wire. Chromium never
     exposes the announced Content-Length on an intercepted request,
     so without this the outgoing set carries no length and the
     transport can send the POST bodyless or chunked-open, making the
     upstream wait for a body that never completes (the activate.json
     hang signature). Mirrors the spool branch, which sets the spooled
     truth. */
  init.headers?.set("content-length", String(total));
  if (opts.traceId) {
    DIAG.emit({
      category: "TRANSPORT",
      severity: "info",
      message: "stream body buffered in memory: " + total + " bytes, content-length set (#745)",
      traceId: opts.traceId,
    });
  }
  return { ...init, body: buf.buffer };
}

/* #556 relay follow-up: spoolTransportCopy moved to the transport
   seam (app/src/transport-body.ts, materializeBlobBody). The hop
   chain now carries the spooled File itself: the relay port takes
   it by structured clone, and the wisp dispatches materialize their
   own bounded copy. The measured ceiling (8 MiB rides, 16 MiB kills
   the renderer) lives with the copy that enforces it. */

/* #730 perf pass: single-flight coalescing at the upstreamFetch choke
   point. During a first-load burst the same URL is sometimes dispatched
   twice within the same tick (preload scanner racing the parser, module
   graph fan-out, a retry racing a still-live original); each duplicate
   pays its own round trip through the one wisp socket. Only idempotent
   bodyless GET/HEAD requests with identical wire-relevant headers join
   one in-flight upstream fetch; every waiter gets its own teed body
   stream. The entry dies with the fetch, so nothing is ever SERVED from
   the coalescing map - this is not a cache, and isolated (#577) list
   loads never join. */
export function singleFlightKey(
  method: string,
  dest: string,
  headers: Headers,
  body: unknown,
): string | null {
  const m = method.toUpperCase();
  if (m !== "GET" && m !== "HEAD") return null;
  if (body != null) return null;
  return JSON.stringify([
    m,
    dest,
    headers.get("cookie") ?? "",
    headers.get("authorization") ?? "",
    headers.get("accept") ?? "",
    headers.get("range") ?? "",
  ]);
}

/** Pure and parameterizable so tests drive it without a network (the
    #730 gate-test pattern). One shared run per key; waiter i receives
    branch i of the teed body. */
export function makeSingleFlight() {
  interface Entry {
    done: Promise<Response[]>;
    count: number;
    aborted: number;
    ctl: AbortController;
  }
  const inflight = new Map<string, Entry>();
  return async function coalesce(
    key: string | null,
    signal: AbortSignal | undefined,
    run: (sig: AbortSignal) => Promise<Response>,
  ): Promise<Response> {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException("request aborted", "AbortError");
    }
    if (key === null) return run(signal ?? new AbortController().signal);
    let entry = inflight.get(key);
    if (!entry) {
      const ctl = new AbortController();
      const created: Entry = { done: null as unknown as Promise<Response[]>, count: 0, aborted: 0, ctl };
      created.done = run(ctl.signal).then((resp) => {
        /* Build one Response per waiter before anyone can read: chain
           tee() so waiter i gets branch i and the last keeps the tail.
           A null body (HEAD/204/304) rebuilds per waiter. */
        const raw = (resp as Response & { rawHeaders?: Array<[string, string]> }).rawHeaders;
        const mk = (body: ReadableStream<Uint8Array> | null): Response => {
          const out = new Response(body, { status: resp.status, statusText: resp.statusText, headers: resp.headers });
          if (Array.isArray(raw)) (out as Response & { rawHeaders?: Array<[string, string]> }).rawHeaders = raw;
          return out;
        };
        const n = created.count;
        const out: Response[] = [];
        let master = resp.body;
        for (let i = 0; i < n; i++) {
          if (!master) {
            out.push(mk(null));
          } else if (i === n - 1) {
            out.push(mk(master));
          } else {
            const [mine, rest] = master.tee();
            out.push(mk(mine));
            master = rest;
          }
        }
        return out;
      });
      entry = created;
      inflight.set(key, entry);
      /* the entry dies with the fetch: this map never serves a settled answer */
      void entry.done.then(
        () => { if (inflight.get(key) === entry) inflight.delete(key); },
        () => { if (inflight.get(key) === entry) inflight.delete(key); },
      );
    }
    const e = entry;
    const myIndex = e.count++;
    /* the shared fetch aborts only when EVERY waiter aborted; one
       waiter's cancel never cancels the others' shared upstream call */
    const onAbort = () => {
      e.aborted++;
      if (e.aborted >= e.count) e.ctl.abort();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const cleanup = (): void => {
      signal?.removeEventListener("abort", onAbort);
    };
    return e.done.then(
      (resps) => {
        cleanup();
        if (signal?.aborted) throw signal.reason ?? new DOMException("request aborted", "AbortError");
        return resps[myIndex];
      },
      (err) => {
        cleanup();
        throw err;
      },
    );
  };
}

const upstreamSingleFlight = makeSingleFlight();

async function upstreamFetch(
  dest: string,
  init: { method: string; headers: Headers; body?: BodyInit | null; signal?: AbortSignal },
  policy: CompiledPolicy,
  rtype: ResourceType,
  traceId: string,
  /* #577: isolated = fail without touching the shared client (the
     ghostery list load). */
  isolated = false,
): Promise<Response> {
  if (init.signal?.aborted) {
    throw init.signal.reason ?? new DOMException("request aborted", "AbortError");
  }
  /* #730 perf pass: coalesce identical in-flight idempotent fetches into
     one upstream dispatch; isolated list loads and non-idempotent or
     body-carrying requests pass through uncoalesced. */
  if (!isolated) {
    const sfKey = singleFlightKey(init.method, dest, init.headers, init.body);
    if (sfKey !== null) {
      return upstreamSingleFlight(sfKey, init.signal, (sig) =>
        upstreamFetchDirect(dest, { ...init, signal: sig }, policy, rtype, traceId, isolated),
      );
    }
  }
  return upstreamFetchDirect(dest, init, policy, rtype, traceId, isolated);
}

async function upstreamFetchDirect(
  dest: string,
  init: { method: string; headers: Headers; body?: BodyInit | null; signal?: AbortSignal },
  policy: CompiledPolicy,
  rtype: ResourceType,
  traceId: string,
  isolated = false,
): Promise<Response> {
  if (init.signal?.aborted) {
    throw init.signal.reason ?? new DOMException("request aborted", "AbortError");
  }
  /* #154: the transport-side match. Behavior rules (native, rewrite)
     must not capture the wire: a native host rule composes with the
     transport rules instead of falling onto the default wisp stack. */
  const rule = transportMatch(policy, dest, rtype);
  /* #155 + 2026-10-14 report: buffer a stream body only when a replay
     path can actually fire for this request (a relay rule with a
     registered channel, or an announced body the single retry can
     replay); otherwise it streams one-shot. */
  /* #354: an idle worker restart drops the registered relay port and
     controllerchange never fires, so relay-routed hosts degraded to
     the wasm transport (the SSL error 35 class). Before falling back,
     ask the embedder to re-register once and wait, bounded. */
  if (rule && rule.route === "relay" && !relayAvailable()) {
    await requestRelayReRegister(RELAY_RE_REGISTER_MS, traceId, dest);
  }
  const relayPossible = !!rule && rule.route === "relay" && relayAvailable();
  /* #168: a wisp rule rides the secondary wasm client when the
     embedder announced a public endpoint; its bodies are
     strings/ArrayBuffers too, so the same replay buffering gate
     applies. */
  const wispPossible = !!rule && rule.route === "wisp" && altConfigured();
  /* #556 relay follow-up: a relay-routed request may hand the
     embedder a spooled File body (structured clone over the port),
     so the pure relay signal gates the spool eligibility here; a
     wisp-routed request keeps the memory-buffer paths (the artifact
     carries strings/ArrayBuffers; transport-body.ts bounds the
     materialized copy it makes from a File). The spool rides the
     same default-on zl:config spoolUploads authorization as the
     hop chain. */
  init = await replayableInit(init, {
    relayPossible: relayPossible || wispPossible,
    relayFilePossible: relayPossible,
    spoolAuthorized: spoolUploadsEnabled(),
  });
  /* The spooled File outlives the dispatch (the relay clones it
     onto the port at post time; wisp materializes its bounded copy
     inside the fetch) and is released once this fetch settles - a
     failed release only leaks a file the orphan sweep reclaims. */
  const reqSpool = (init as { spool?: SpoolHandle }).spool;
  try {
    if (rule && rule.route === "relay") {
      const rr = await relayFetch(dest, init, traceId);
      if (rr) {
        traceDecision({ subsystem: "policy", rule: rule.id, original: dest, result: "relay", resource: rtype, traceId });
        relayRecord();
        return rr;
      }
      DIAG.emit({
        traceId,
        requestId: traceId,
        category: "TRANSPORT",
        cause: "proxy",
        severity: "warning",
        stage: "UPSTREAM_REQUEST",
        message: 'policy route "relay" without an embedder channel: fetch falls back to the wisp transport',
        url: dest,
      });
    }
    /* #168: hosts the operator routed "wisp" ride the secondary wasm
       client through the announced public endpoint (the brave-search
       class: the relay transport is refused, the wasm ClientHello is
       accepted). No endpoint announced, or a failed wisp-route fetch:
       fall through to the default path, never a silent gap. */
    if (rule && rule.route === "wisp") {
      if (!wispPossible) {
        DIAG.emit({
          traceId,
          requestId: traceId,
          category: "TRANSPORT",
          cause: "proxy",
          severity: "warning",
          stage: "UPSTREAM_REQUEST",
          message: 'policy route "wisp" without an announced public endpoint: fetch falls back to the default transport',
          url: dest,
        });
      } else {
        try {
          const wr = await altWispFetch(dest, init, traceId);
          traceDecision({ subsystem: "policy", rule: rule.id, original: dest, result: "wisp", resource: rtype, traceId });
          wispRecord();
          return wr;
        } catch (err) {
          /* #444: a failed alternate transport may already have delivered
             the write. An outer fallback must honor the same replay gate
             as the transport's own retry, including one-shot bodies and
             cancellation. Only engine-owned pre-dispatch evidence permits a
             replayable non-idempotent method to try another endpoint. */
          if (
            init.signal?.aborted ||
            (err instanceof Error && err.name === "AbortError") ||
            !canReplayAfterFailure(init, err)
          ) {
            DIAG.emit({
              traceId, requestId: traceId, category: "TRANSPORT", cause: "proxy",
              severity: "warning", stage: "UPSTREAM_REQUEST", url: dest,
              message: 'policy route "wisp" failed: fallback refused because delivery is unknown, the body is one-shot, or the caller cancelled',
              technicalReason: String(err),
            });
            throw err;
          }
          DIAG.emit({
            traceId,
            requestId: traceId,
            category: "TRANSPORT",
            cause: "proxy",
            severity: "warning",
            stage: "UPSTREAM_REQUEST",
            message: 'policy route "wisp" fetch failed: falling back to the default transport',
            technicalReason: String(err),
            url: dest,
          });
        }
      }
    }
    /* #226: thread the trace id so cooldown relay failures are
       attributed in the diagnostics ring. #730 perf pass: documents,
       scripts and styles ride the dispatch gate's critical tier so the
       paint-critical path is not queued behind telemetry during a burst. */
    const priority: "high" | "normal" =
      rtype === "document" || rtype === "script" || rtype === "style" ? "high" : "normal";
    return wispTransport.fetch(dest, init, traceId, { isolated, priority });
  } finally {
    if (reqSpool) void reqSpool.release().catch(() => {});
  }
}

/** #290 residual (2026-10-20 sorry-page report): recovery candidates
    are upstream fetches and must ride the same relay/wisp transport
    decision as the page's own subresources. A lambda over the raw
    wisp client here died on relay-only embedders (their password-
    authed /wisp/ endpoint) and took the whole flag-surgery and
    flat-asset retry path down with it. */
export function recoveryUpstream(
  policy: CompiledPolicy,
  rtype: ResourceType,
  traceId: string,
): FlatFetch {
  return (u, init) => upstreamFetch(u, init, policy, rtype, traceId);
}

/** #381: Ghostery's list fetches ride the same relay/wisp transport
    decision as page subresources instead of a raw wisp lambda: on
    relay-only embedders (password-authed /wisp/) the raw lambda is
    auth-refused, remote lists silently never loaded and only the
    built-in local rules stayed active. Hop following and the SSRF
    judgment stay with upstreamFetch and the embedder edge. */
export function ghosteryListFetch(dest: string, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  const method = init?.method ?? "GET";
  return loadPolicy().then((policy) =>
    upstreamFetch(dest, { method, headers }, policy, "fetch", DIAG.trace(), true),
  );
}

/** #538: the guest network bridge. A guest realm's fetch() travels its
    port to the guest kernel, which validates it fail-closed and hands
    it here. The request rides upstreamFetch, so SSRF, policy rules,
    the transport decision (relay/wisp/native, never a raw lambda) and
    diagnostics all apply exactly as for engine subresources. Cookies:
    the guest realm is not a controlled client, so the default-profile
    jar applies (clientless), guest-supplied Cookie and Host headers
    were already dropped kernel-side like forbidden header names, and
    response cookies store into the jar here, never onto the engine
    origin. The bridge never touches handleFetch, so a guest answer
    can never originate a guest dispatch: recursion stays impossible
    by construction. */
guestWireFetch(async (r) => {
  const traceId = DIAG.trace();
  const headers = new Headers(r.headers);
  const jarCookie = cookieHeaderFor(r.url);
  if (jarCookie && !headers.has("cookie")) headers.set("cookie", jarCookie);
  const policy = await loadPolicy();
  const resp = await upstreamFetch(
    r.url,
    { method: r.method, headers, body: r.body ?? undefined },
    policy,
    "fetch",
    traceId,
  );
  /* Response cookies belong to the jar, exactly as any engine fetch. */
  const jh = jarHeaders(resp);
  const gsc = (jh as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  const setCookies = typeof gsc === "function" ? gsc.call(jh) : [];
  for (const c of setCookies) applySetCookie(r.url, new Headers([["set-cookie", c]]));
  const outHeaders: Record<string, string> = {};
  resp.headers.forEach((v, k) => {
    if (k !== "set-cookie" && k !== "set-cookie2") outHeaders[k] = v;
  });
  const bodyless = r.method === "HEAD" || resp.status === 204 || resp.status === 205 || resp.status === 304;
  const body = bodyless ? null : await guestBridgeBody(resp);
  DIAG.emit({
    traceId,
    requestId: traceId,
    category: "TRANSPORT",
    cause: "proxy",
    severity: "info",
    stage: "UPSTREAM_REQUEST",
    message: "guest fetch served through the engine pipeline (#538)",
    url: r.url,
  });
  return { status: resp.status, statusText: resp.statusText, headers: outHeaders, body };
});

/* #596: the guest clients facade enumerates the engine's real
   virtual-page contexts (VCTX) through this provider: the kernel
   answers clients.matchAll()/get() from it. Worker-kind clients are
   approximated from the establishing request's destination
   (documented in docs/virtual-service-worker-phase2.md). */
guestWireClients(() =>
  [...VCTX.values()].map((c) => ({ id: c.id, url: c.currentUrl, kind: c.clientKind ?? "window" })),
);

/** #538: bounded body read for the guest bridge. A response whose
    content-length already exceeds the cap, or whose stream crosses it,
    fails the guest fetch closed instead of buffering without end. */
async function guestBridgeBody(resp: Response): Promise<string> {
  const cl = resp.headers.get("content-length");
  if (cl && Number(cl) > GUEST_FETCH_BODY_MAX) {
    throw new Error("guest bridge response above the size cap");
  }
  if (!resp.body) return await resp.text();
  const reader = resp.body.getReader();
  const dec = new TextDecoder();
  let out = "";
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > GUEST_FETCH_BODY_MAX) {
      void reader.cancel().catch(() => {});
      throw new Error("guest bridge response above the size cap");
    }
    out += dec.decode(value, { stream: true });
  }
  return out + dec.decode();
}

/** #179: the page cache spans jar profiles and sessions; clearing it
    jar or switching profile drops it so one account's cached pages
    never surface for another. */
export async function pageCacheClear(): Promise<void> {
  try {
    await discardLegacyPageCache();
    /* #688: the asset bucket shares the clear - its entries span the
       same jar profiles and sessions as pages, so a profile switch
       must drop both. */
    await withPageCacheMutation(async () => {
      for (const bk of [PAGE_BUCKET, ASSET_BUCKET]) {
        const cache = await caches.open(bk.cache);
        const index = await pageCacheIndex(cache, bk.index);
        for (const k of await cache.keys()) await cache.delete(k);
        if (index) for (const k of await index.keys()) await index.delete(k);
      }
      pageCacheUsage.clear();
    });
  } catch {
    /* no storage: nothing to clear */
  }
}

async function cacheRefreshFetch(
  req: Request,
  validators?: { etag?: string | null; lastModified?: string | null },
  destOverride?: string,
  context: CookieRequestContext = {},
): Promise<{ resp: Response; finalUrl: string }> {
  /* Issue #38: engine routes keep the query outside the encoded
     destination; a foreign (#34) cached entry is keyed by the full
     target URL, and its pathname is not a decodable route. Compose
     the destination per shape - the old form glued a null decode of
     a foreign path onto its query. #184: a redirected entry carries
     its final URL and refreshes there; the fetch follows hops so the
     refresh can actually update the entry. */
  const u = new URL(req.url);
  let route = decodePath(u.pathname);
  /* #296 class: script-src split routes decode only via recoverPath. */
  if (!route) route = recoverPath(u.pathname);
  let dest = destOverride ?? (route ? mergeRouteSearch(route, u.search) : u.href);
  let finalUrl = dest;
  const policy = await loadPolicy();
  const traceId = DIAG.trace(context.clientId);
  const rtype = classifyRtype(reqDest(req), "").toLowerCase() as ResourceType;
  const eligible = (target: string) => {
    if (req.credentials === "omit") return false;
    if (req.credentials === "include" || !context.initiator) return true;
    try { return new URL(target).origin === new URL(context.initiator).origin; }
    catch { return false; }
  };
  /* ponytail: five hops, the same practical ceiling as the live hop
     chain; the honest 3xx surfaces beyond it. */
  for (let hop = 0; ; hop++) {
    const headers = new Headers();
    /* 1.4 Boride: cache refreshes carry the jar's Cookie header too. */
    const jarCookie = eligible(dest) ? cookieHeaderFor(dest, context) : null;
    if (jarCookie) headers.set("cookie", jarCookie);
    /* #115: send the stored validators so the origin can answer 304
       (they belong to the original destination only). */
    if (hop === 0) {
      if (validators?.etag) headers.set("if-none-match", validators.etag);
      if (validators?.lastModified) headers.set("if-modified-since", validators.lastModified);
    }
    const resp = await upstreamFetch(dest, { method: "GET", headers, signal: req.signal }, policy, rtype, traceId);
    if (eligible(dest)) {
      const admitted = applySetCookie(dest, jarHeaders(resp), context.clientId);
      if (admitted.some(r => r.stored || r.deleted)) {
        void pushDocCookieView(context.clientId ?? "");
        await flushJarPersist();
      }
    }
    const loc = resp.headers.get("location");
    if (REDIRECT_STATUSES.has(resp.status) && loc && hop < 5) {
      /* #201 hygiene: the redirect body is never read - cancel it. */
      if (resp.body) void resp.body.cancel().catch(() => {});
      /* #376: each refresh hop passes the upgrade and block gates the
         live hop chain applies (destUpgraded, siteDisabled, rules). A
         blocked hop throws: the stale copy stays served and nothing
         unchecked is stored. */
      const next = destUpgraded(new URL(loc, dest).href);
      const hopRule = applyRules(await loadRules(), next, classifyRtype(next, "").toLowerCase() as ResourceType);
      if (siteDisabled(next) || hopRule.action === "block") {
        throw new Error("cache refresh stopped by a block rule on a redirect hop");
      }
      finalUrl = next;
      dest = finalUrl;
      continue;
    }
    return { resp, finalUrl };
  }
}

/** #115: a wire 304 answering a conditional fetch keeps the stored
    body. Re-match the entry (a fresh stream of the same stored body),
    carry over any updated validators from the 304, bump the
    stored-at time, and put the same body back. No bytes are
    re-transferred and nothing is buffered: the body streams from the
    stored entry into the cache. */
async function bumpStoredEntry(req: Request, notModified: Response): Promise<void> {
  try {
    const cache = await caches.open(cacheBucketFor(req).cache);
    const cur = await cache.match(req);
    if (!cur) return;
    const h = new Headers(cur.headers);
    const etag = notModified.headers.get("etag");
    const lm = notModified.headers.get("last-modified");
    if (etag) h.set("etag", etag);
    if (lm) h.set("last-modified", lm);
    h.set(ZL_CACHED_AT, String(Date.now()));
    await cache.put(req, new Response(cur.body, { status: 200, headers: h }));
  } catch {
    /* offline or storage failure: the copy already served is unaffected */
  }
}

/** #115: the no-cache revalidate-before-use path. The conditional
    fetch is awaited: a 304 serves the stored view, a 200 stores and
    serves the surgered fresh view (cookies are admitted on each refresh
    hop against the requesting profile), and
    anything else (transport failure included) returns null so the
    request bypasses to the live path and gets an honest result.
    ponytail: no coalescing here - concurrent no-cache hits each pay
    their own conditional fetch; a shared in-flight probe keyed by URL
    is the upgrade path if a hot no-cache resource measurably hurts. */
async function revalidateBeforeUse(req: Request, hit: Response, context: CookieRequestContext): Promise<Response | null> {
  try {
    /* #184: a redirected entry revalidates against its stored final
       URL, and the probe follows hops like the SWR refresh. */
    const { resp: probe, finalUrl: probeUrl } = await cacheRefreshFetch(
      req,
      {
        etag: hit.headers.get("etag"),
        lastModified: hit.headers.get("last-modified"),
      },
      hit.headers.get(ZL_FINAL_URL) ?? undefined,
      context,
    );
    if (probe.status === 304) {
      await bumpStoredEntry(req, probe);
      return hit;
    }
    if (probe.ok) return (await pageCacheStore(req, probe, true, probeUrl, context.clientId)) ?? null;
    return null;
  } catch {
    return null;
  }
}

/* ---- Fetch interception -------------------------------------------- */

/** Fixed-vocabulary page/worker instrumentation header. It is diagnostic
    metadata only, never an authorization or routing signal. The request
    engine strips it before the upstream hop. */
export const REQUEST_INITIATOR_HEADER = "x-zl-i";

/** Classify browser evidence or the diagnostic marker inserted by our
    wrappers. A page can forge that header, so it is never a trust
    boundary and only changes the inspector label. Empty/unproven
    requests stay UNKNOWN. */
export function requestInitiator(req: Request): string {
  const marked = req.headers.get(REQUEST_INITIATOR_HEADER);
  if (marked === "fetch") return "FETCH";
  if (marked === "xhr") return "XHR";
  if (marked === "beacon") return "SEND_BEACON";
  if (marked === "worker") return "WORKER_FETCH";
  if (req.mode === "navigate") return "NAVIGATION";
  if ((req.headers.get("accept") ?? "").toLowerCase().includes("text/event-stream")) return "EVENTSOURCE";
  if (req.destination) return "RESOURCE";
  return "UNKNOWN";
}

/** Request headers shared with extension interception APIs.
    Internal attribution metadata is never part of the extension-facing
    WebRequest surface. */
export function extensionRequestHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, name) => {
    if (name.toLowerCase() !== REQUEST_INITIATOR_HEADER) out[name] = value;
  });
  return out;
}

/** The request destination from the spec source of truth first:
    sec-fetch-* are forbidden headers the browser's network layer
    adds, and SW-visible requests can lack them entirely (Firefox;
    the repo's own #40), so every sec-fetch-dest header read goes
    through here. request.destination is set on every FetchEvent
    request; its "" (fetch/XHR) is what the header calls "empty", so
    the helper maps it and never returns a bare "". */
export function reqDest(req: Request): string {
  if (req.destination) return req.destination;
  return (req.headers.get("sec-fetch-dest") ?? "").toLowerCase() || "empty";
}

/** Classify a request by destination plus response content-type.
    The devtools network panel filters on this; honest fallbacks only:
    unknown destinations and unknown content types report OTHER. */
export function classifyRtype(destHeader: string, contentType: string): string {
  const d = destHeader.toLowerCase();
  const ct = contentType.toLowerCase();
  if (d === "document") return "DOCUMENT";
  /* #103: iframe/frame/fencedframe/embed/object/xslt are document
     destinations too (a subframe entry navigation carries
     sec-fetch-dest "iframe"); DOC_DESTS is the one classification
     table, shared with the transit refinement. */
  if (DOC_DESTS.has(d)) return "DOCUMENT";
  if (d === "style" || ct.includes("text/css")) return "STYLE";
  if (d === "script" || /javascript|ecmascript/.test(ct)) return "SCRIPT";
  if (d === "image" || ct.startsWith("image/")) return "IMAGE";
  if (d === "font" || /font|woff|ttf|otf/.test(ct)) return "FONT";
  if (d === "audio" || d === "video" || ct.startsWith("audio/") || ct.startsWith("video/"))
    return "MEDIA";
  if (d === "worker" || d === "sharedworker" || d === "serviceworker") return "WORKER";
  if (d === "manifest" || ct.includes("manifest")) return "MANIFEST";
  if (d === "websocket") return "WEBSOCKET";
  if (d === "eventsource" || ct.includes("event-stream")) return "EVENTSOURCE";
  if (ct.includes("wasm")) return "WASM";
  if (d === "empty") return "FETCH";
  return "OTHER";
}

/** Content-script injection URLs for this document: one bridge per
    matching declared script set (each carries its own js/css/run_at).
    Zero installed extensions means an empty array: no added work on
    the hot path beyond one array scan. */
export function csInjectUrls(target: string, req: Request, parentUrl?: string): string[] {
  const exts = extensions.list();
  if (exts.length === 0) return [];
  const dest = reqDest(req);
  let subframe = dest === "iframe" || dest === "object";
  /* An engine document embedded by the host app is the browsing
     pane main surface, not a genuine in-page subframe: declared
     scripts without all_frames must run there. The frame keeps
     subframe semantics unless its parent is a parseable non-about
     URL on neither a NAVH route nor an engine route (a host page);
     absent or unparseable parents fail closed. */
  if (subframe && parentUrl) {
    try {
      const pu = new URL(parentUrl);
      const hostParent =
        pu.protocol !== "about:" &&
        !pu.pathname.startsWith(NAVH + "/") &&
        !isEnginePath(pu.pathname) &&
        /* Injector phase 2: a query-shape parent is a proxied page. */
        queryHandleToken(pu.search) === null;
      if (hostParent) subframe = false;
    } catch {
      /* ponytail: unparseable parent keeps subframe semantics */
    }
  }
  const urls: string[] = [];
  for (const r of resolveContentScripts(exts, target, subframe)) {
    if (r.js.length === 0 && r.css.length === 0) continue;
    urls.push(
      CS_ROUTE +
        r.extId +
        "/__bridge.js?cfg=" +
        encodeURIComponent(
          JSON.stringify({ ext: r.extId, js: r.js, css: r.css, runAt: r.runAt }),
        ),
    );
  }
  if (exts.some((x) => x.enabled && x.permissions.includes("scripting"))) {
    urls.push(CS_ROUTE + "__scripting.js");
  }
  return urls;
}

/* ---- Route-shape persistence (issue #17) -------------------------- */

/* The rotated prefix/scheme used to be in-memory only: a worker
   restart reverted to the default and long-lived pages silently lost
   their route shape (their /zl/ routes became passthroughs answered by
   the host's no-worker notice, zl:ping still ok). The shape now
   persists in a dedicated Cache Storage entry and restores on every
   worker start; zl:ping and the zl:config ack also echo it so embedders
   can detect drift. zl:teardown drops every cache, this one included,
   which is the intended full reset. */
const ZL_ROUTE_CACHE = "zeolite-route-v1";
/* #82: computed per call, not at module eval, so the engine module
   stays importable under vitest (node has no self.registration);
   the value is identical for the worker lifetime (the registration
   scope never changes mid-evaluation). */
const routeKeyUrl = () => new URL("route-config.kdl", self.registration.scope).href;
/* The pre-KDL deployment persisted the shape as JSON; the restore
   still reads that entry, the persist writes KDL only. */
const routeKeyUrlLegacy = () => new URL("route-config.json", self.registration.scope).href;
const routeRestore: Promise<void> = (async () => {
  try {
    const cache = await caches.open(ZL_ROUTE_CACHE);
    const hit = await cache.match(routeKeyUrl());
    if (hit) {
      /* KDL shape: route-config prefix "/j/" https-upgrade #true nav-handles #false query-routes #true adaptive-transit #false strict-opacity #false coi #false */
      const [node] = parseKdl(await hit.text());
      if (node && node.name === "route-config") {
        /* Control-plane torture fix: a poisoned persisted prefix ("",
           "/", a reserved root) restored verbatim on every boot kept
           the engine wedged across restarts; an invalid shape falls
           back to the default instead. */
        if (
          !setScheme(
            typeof node.props.prefix === "string" ? node.props.prefix : "/j/",
          )
        ) {
          setScheme("/j/");
        }
        if (typeof node.props["https-upgrade"] === "boolean") setHttpsUpgrade(node.props["https-upgrade"]);
        if (typeof node.props["nav-handles"] === "boolean") setNavHandles(node.props["nav-handles"]);
        /* #633: the query-shape flag persists with the route shape so
           an idle-killed worker restores it too. */
        if (typeof node.props["query-routes"] === "boolean") setQueryRoutes(node.props["query-routes"]);
        /* #539: the learned-transit kill switch persists with the route
           shape: a worker restart must not silently rearm demotion
           that the operator turned off. */
        if (typeof node.props["adaptive-transit"] === "boolean") setAdaptiveTransit(node.props["adaptive-transit"]);
        /* #609: the strict-opacity custody policy persists with the
           route shape: an idle-killed worker must not silently
           re-answer mints with legacy routes after the operator
           turned strict mode on. */
        if (typeof node.props["strict-opacity"] === "boolean") setStrictOpacity(node.props["strict-opacity"]);
        /* #749: the COI arm persists with the route shape: an
           idle-killed worker must not silently disarm isolation
           under pages that already expect crossOriginIsolated. */
        if (typeof node.props["coi"] === "boolean") setCoi(node.props["coi"]);
        /* 2026-10-15: the announced public wisp endpoint persists with
           the route shape so an idle-killed worker instance restores
           it on restart - the embedder re-announces only on
           controllerchange, which never fires for an instance
           restart; without this the wisp route vanished after the
           first ~30s idle kill. */
        if (typeof node.props["wisp-endpoint"] === "string") altRegister(node.props["wisp-endpoint"]);
        /* LobsterBrowse primary endpoint choice (zl:wispPrimary). State
           only: the libcurl client is not up yet at restore time. */
        if (typeof node.props["wisp-primary"] === "string") {
          const p = normalizeWispUrl(node.props["wisp-primary"]);
          if (p) setPrimaryWispOverride(p);
        }
      }
    } else {
      const legacy = await cache.match(routeKeyUrlLegacy());
      if (legacy) {
        const cfg = (await legacy.json()) as { prefix?: string; httpsUpgrade?: boolean; navHandles?: boolean };
        /* Same torture fix as the KDL arm: a poisoned legacy shape
           falls back to the default instead of restoring the wedge. */
        if (!setScheme(cfg.prefix ?? "/j/")) setScheme("/j/");
        if (typeof cfg.httpsUpgrade === "boolean") setHttpsUpgrade(cfg.httpsUpgrade);
        if (typeof cfg.navHandles === "boolean") setNavHandles(cfg.navHandles);
      }
    }
  } catch {
    /* storage unavailable: defaults stay until the next zl:config */
  }
  /* #55: the opaque route key restores alongside the shape. First
     boot mints a fresh 16-byte key and persists it. Storage
     unavailable keeps the legacy codec for this worker lifetime:
     routes stay browser-decodable, the documented degraded mode.
     The full decode history also restores: minting uses the newest
     key, decode accepts every key this deployment minted, so routes
     already handed to pages, history and the address bar keep
     working across a restart instead of stranding. */
  try {
    let history = await loadRouteHistory();
    if (history === null) {
      /* #399: the read failed (not empty) - one retry after a beat; a
         transient IDB failure at boot must not be mistaken for first
         boot, and minting over it would replace the decode set with
         the fresh key alone. */
      await new Promise((r) => setTimeout(r, 150));
      history = await loadRouteHistory();
    }
    if (history === null) {
      /* still failing: keyed codec stays off for this worker lifetime
         (the documented degraded mode); nothing is overwritten and
         the next restart recovers fully. */
      return;
    }
    if (history.length === 0) {
      const fresh = crypto.getRandomValues(new Uint8Array(16));
      await saveRouteKey(fresh);
      /* #395-class honesty note: saveRouteKey preserves the stored
         history, so the re-read restores the FULL decode set instead
         of the fresh key alone; a failing re-read falls back to the
         fresh key. */
      history = (await loadRouteHistory()) ?? [fresh];
    }
    setRouteKey(b64uEncode(history[0]!));
    setRouteKeys(history.map(b64uEncode));
  } catch {
    /* storage unavailable: keyed codec stays off */
  }
})();
/* #249: bounded - a hung Cache Storage open must not wedge every
   fetch that awaits the route shape. */
export const routeReady: Promise<void> = raceBoot(routeRestore, "route shape restore").then(() => undefined);

export async function persistRoute(prefix: string): Promise<void> {
  try {
    await (await caches.open(ZL_ROUTE_CACHE)).put(
      routeKeyUrl(),
      new Response(
        "route-config prefix " +
          JSON.stringify(prefix) +
          " https-upgrade " +
          (isHttpsUpgrade() ? "#true" : "#false") +
          " nav-handles " +
          (navHandlesEnabled() ? "#true" : "#false") +
          " query-routes " +
          (queryRoutesEnabled() ? "#true" : "#false") +
          " adaptive-transit " +
          (adaptiveTransitEnabled() ? "#true" : "#false") +
          " strict-opacity " +
          (strictOpacityEnabled() ? "#true" : "#false") +
          " coi " +
          (coiEnabled() ? "#true" : "#false") +
          (altEndpoint() ? " wisp-endpoint " + JSON.stringify(altEndpoint()) : "") +
          (primaryWispOverrideValue() ? " wisp-primary " + JSON.stringify(primaryWispOverrideValue()) : ""),
      ),
    );
  } catch {
    /* storage unavailable: the in-memory rotation still works */
  }
}

/* #609: strict-mode opacity downgrade accounting. The page-realm
   fallbacks (the bootstrap mint seam, the navguard encode, the
   worker prelude, the plaintext ?url= embed, a mint-refused direct
   fetch) cannot hard-fail by design - refusing would strand the
   page - so under strict opacity they keep serving and the worker
   records the downgrade here. One row per (seam, site) per worker
   lifetime: the row names the policy breach, not every request
   that rides it, so the diag ring cannot be flooded. */
const opacityDowngrades = new Set<string>();
function opacityDowngrade(e: FetchEvent, seam: string, dest: string): void {
  let site = dest;
  try {
    site = new URL(dest).origin;
  } catch {
    /* keep the raw string */
  }
  const key = seam + " " + site;
  if (opacityDowngrades.has(key)) return;
  opacityDowngrades.add(key);
  const tid = DIAG.trace(e.resultingClientId || e.clientId);
  DIAG.emit({
    traceId: tid,
    requestId: tid,
    category: "REWRITE",
    severity: "warning",
    stage: "REQUEST_INTERCEPTED",
    message: "opacity downgrade: " + seam + " served a non-opaque shape under strict mode (site " + site + ")",
    url: dest,
  });
}

/* Issue #31: an in-engine navigation must land on the engine-owned
   error page, never on a bare text/plain strand. Route decode
   failures, disabled sites and policy blocks are all
   navigation-capable; subresources keep the honest short text body
   (no UI, per issue #3). Every strand also lands in the netLog ring
   with a fresh trace id (status, reason, engine transport), so the
   failure is visible in the embedder's DevTools network panel and
   joinable with the diagnostics rings - a strand is never a silent
   404. */
/** #492-class parked challenge handoff: the SW serves the completed
    challenge's content for the pass-challenge request, so a GET
    navigation would commit the engine-owned challenge URL and park
    there - every relative URL and every navguard prel then resolves
    against the wrong base (the live startpage favicon and ads-iframe
    strands). Mint the visible handle form of the repaired redir
    destination - the query shape when the host opted in, the NAVH
    path shape otherwise, the plain opaque route as the no-key
    fallback - and hand the browser a same-origin 302 instead: the
    re-navigation rides the ordinary pipeline with the clearance
    cookie already in the jar, and the document commits a URL its
    own code can read. Null = no repairable redir destination. */
export function challengeReanchorUrl(fixed: string, rootBinding?: string): string | null {
  let d: string | null = null;
  try {
    const raw = new URL(fixed).searchParams.get("redir");
    if (raw && /^https?:\/\//i.test(raw)) d = new URL(raw).href;
  } catch {
    return null;
  }
  if (!d) return null;
  /* Stored-handle transport: the re-anchor rides the navset mint route (the SW
     302s to the clean tail and records the handle), never a token in the URL. */
  const ns = queryRoutesEnabled() ? buildNavSetUrl(d, NAVH_TTL_MS, rootBinding) : null;
  if (ns) return ns.url;
  const h = buildNavHandleUrl(d, NAVH_TTL_MS, rootBinding);
  if (h) return h;
  return encodeDest(d);
}

/* #612/#634: the nav marker is engine vocabulary in a PATH too. A
   destination whose path ends /__zl_nav__/<b64u> was page-built by
   resolving the marker against a virtual origin (a page parked on a
   marker route decorating its own opaque path, a mint-fallback
   anchor read); dialed verbatim the marker path reached the real
   site upstream (Google 404 #612, HTTP.sys 400 #634). The payload IS
   the destination; the marker URL's own search is the page's
   decoration and unions onto the payload (mergeRouteSearch
   semantics, outer params winning per key). Null = no decodable
   marker in the path; a marker-shaped tail whose payload does not
   decode fails closed (never dialed). Bounded: a payload that itself
   carries a marker resolves too (page chains), max three hops. Only
   the observed end-of-path shape resolves; a marker mid-path with
   trailing segments keeps the legacy behavior if a live case ever
   names it. */
export function markerPathDest(dest: string): string | null {
  let resolved: string | null = null;
  let d = dest;
  for (let hop = 0; hop < 3; hop++) {
    let u: URL;
    try {
      u = new URL(d);
    } catch {
      return resolved;
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") return resolved;
    const cut = u.pathname.lastIndexOf(NAV + "/");
    if (cut < 0) return resolved;
    const tail = u.pathname.slice(cut + NAV.length + 1);
    if (!/^[A-Za-z0-9_-]+\/?$/.test(tail)) return resolved;
    const bytes = b64uDecode(tail.replace(/\/$/, ""));
    if (!bytes) return null;
    let inner: string;
    try {
      inner = new TextDecoder().decode(bytes);
    } catch {
      return null;
    }
    if (!/^https?:\/\//.test(inner)) return null;
    d = u.search ? mergeRouteSearch(inner, u.search) : inner;
    resolved = d;
  }
  return resolved;
}

/** #101/#157: resolve a <parent route>/__zl_prel__/<encoded input>
    path to its destination. The parent may be a scheme route or a
    NAVH handle (decodeClientUrl) or a NAV navigation route (legacy
    b64 marker payload). Null = bad route, never a guess. */
export function navpResolve(pathname: string, engineOrigin?: string, baseFallback?: string | null, effectiveBase?: string | null, parentSearch?: string | null): string | null {
  /* #157/#159: emitters that predate the own-origin re-anchor (or
     unpatched realms) can still pass an absolute engine-origin URL
     as the tail; resolved as absolute it would fetch the engine
     origin root. The strip happens at the shared decode so every
     emitter is covered; tests inject the origin, the SW passes
     none. */
  const eo = engineOrigin ?? (typeof self !== "undefined" && self.location ? self.location.origin : "");
  const cut = pathname.indexOf(NAVP);
  if (cut < 0) return null;
  const parent = pathname.slice(0, cut);
  let base: string | null = null;
  if (parent.startsWith(NAV + "/")) {
    const b = b64uDecode(parent.slice(NAV.length + 1).split(/[?#]/)[0]);
    try {
      const d = b ? new TextDecoder().decode(b) : null;
      base = d && /^https?:\/\//.test(d) ? d : null;
    } catch {
      base = null;
    }
  } else {
    try {
      /* the base origin never matters: decodeClientUrl reads only
         the pathname and the search. #708: a query-shape parent
         carries its committed zlNavh in the REQUEST's search (the
         navguard token arm), so the caller passes it here; without
         it the parent decoded to nothing and the prel died at the
         fallbacks. A parentSearch without zlNavh changes nothing
         (the decode nulls exactly as before). */
      base = decodeClientUrl(
        new URL(parent + (parentSearch === undefined ? "" : parentSearch ?? ""), "https://engine.invalid"),
      );
    } catch {
      base = null;
    }
    /* #393: a NAVH parent past its TTL decodes to nothing here, so a
       prel tail under it 404'd before the clean-form re-mint (#385)
       could run. The MAC-verified expired decode recovers the parent
       destination - the navigation then lands on a FRESH handle via
       navhCleanFromPrel, and prel fetches keep resolving too. A
       tampered or wrong-key token still decodes to nothing: no
       widened reach. */
    if (!base && parent.startsWith(NAVH + "/")) {
      base =
        decodeExpiredNavHandle(parent.slice(NAVH.length + 1).split("/")[0])
          ?.destination ?? null;
    }
  }
  /* #508/#492-class parked prels: the parent path can be an
     engine-owned page URL (the pass-challenge strand the SW served
     content at, so the frame parked there and its prels inherit
     the parked parent). The parked URL's own query carries the
     MAC-verified handle the navigation rode (zlNavh); the caller
     extracts it and passes the decoded destination here, and the
     prel resolves against that - the page's virtual home.
     Fail-closed: no handle, no base, null as before. */
  if (!base) {
    if (baseFallback && /^https?:\/\//i.test(baseFallback)) {
      base = baseFallback;
    } else {
      return null;
    }
  }
  let rel: string | null = null;
  try {
    const after = pathname.slice(cut + NAVP.length);
    /* the emitted shape is <NAVP>/<encoded input>: drop the
       separator slash so a root-relative input stays
       root-relative instead of turning protocol-relative, and a
       relative input keeps directory semantics */
    rel = decodeURIComponent((after.startsWith("/") ? after.slice(1) : after).split(/[?#]/)[0]);
  } catch {
    return null;
  }
  /* The candidate itself can be an engine route, including a
     concatenated one (<token><plaintext>: the JS literal pass once
     minted bare scheme fragments, and the runtime concatenation
     glued the host straight onto the token - the live startpage
     ads-iframe strand). Resolving a route against the parent base
     would bind it to the parent host; decode it as the route it
     is. MAC-verified or fail-closed; a candidate that is not a
     decodable route resolves against the base as before. */
  if (rel.startsWith(currentPrefix())) {
    const r = decodePath(rel) ?? recoverPath(rel);
    if (r && (r.startsWith("http://") || r.startsWith("https://"))) return r;
  }
  try {
    /* #707: the effective base (the transform's folded <base>)
       wins for RELATIVE tails - HTML semantics; an absolute tail
       ignores both anchors by URL construction. */
    const dest = new URL(rel, effectiveBase ?? base);
    /* #157/#159: an engine-origin absolute tail re-resolves as its
       path against the parent destination: the page meant the
       site's path, not the engine origin root. */
    if (eo && dest.origin === eo && (dest.protocol === "https:" || dest.protocol === "http:")) {
      const re = new URL(dest.pathname + dest.search, base);
      return re.protocol === "https:" || re.protocol === "http:" ? re.href : null;
    }
    return dest.protocol === "https:" || dest.protocol === "http:" ? dest.href : null;
  } catch {
    return null;
  }
}
/** #290-class URL fidelity (the Google sei reload): a navigation
    that arrives on a NAVP tail decodes correctly, but the document
    would then park on an opaque pathname with its real path and
    query folded inside the prel segment, so every page-side URL
    re-read (location.search, new URL(location.href)) misparses and
    self-refresh flows re-trigger. Rebuild the same destination on
    the visible handle form the initial navigation minted (#144):
    token + real path + real query. Null = the destination does
    not parse, or no handle can be minted and no parent token
    exists to fall back on (the prel decode then serves it). */
/* #731 stored-handle mint route: /zlsw/navset?h=<token>&u=<b64u clean
   tail>. The SW answers it itself with one same-origin 302 to the clean
   tail and records the handle in the nav store under the navigating
   client(s). h is MAC-verified live-only and must name an origin; u must
   decode to a same-origin path-shaped tail. Anything else fails closed
   with a 404 - a forged h never verifies, so the store never holds an
   attacker token. */
async function navsetRedirect(e: FetchEvent, url: URL): Promise<Response> {
  const bad = (): Response =>
    new Response("zeolite: bad navset", { status: 404, headers: { "content-type": "text/plain" } });
  const h = rawQueryParam(url.search, "h");
  const u = rawQueryParam(url.search, "u");
  const origin = h !== null ? decodeNavHandle(h) : null;
  const tail = u !== null ? b64uDecodeText(u) : null;
  let originOnly = false;
  if (origin !== null) {
    try { originOnly = new URL(origin).origin === origin; } catch { originOnly = false; }
  }
  if (origin === null || !originOnly || tail === null || !tail.startsWith("/") || tail.startsWith("//")) {
    return Promise.resolve(bad());
  }
  let tailUrl: URL;
  try {
    tailUrl = new URL(tail, self.location.origin);
  } catch {
    return Promise.resolve(bad());
  }
  if (queryHandlePathShaped(tailUrl.pathname)) return Promise.resolve(bad());
  const cid = e.clientId || e.resultingClientId || "";
  const rec: NavRec = {
    token: h as string,
    exp: Date.now() + NAVH_TTL_MS,
    root: decodeNavHandleRoot(h as string) ?? undefined,
    origin,
    at: Date.now(),
  };
  const puts = [navPut(cid, tailUrl, rec)];
  if (e.resultingClientId && e.resultingClientId !== cid) puts.push(navPut(e.resultingClientId, tailUrl, rec));
  /* #827: the 302 hop immediately follows the mint, so await the IDB
     write-through here (the redirect latency is already paid): a worker
     restart between mint and redirect still resolves the clean-URL load. */
  await Promise.all(puts);
  return new Response(null, {
    status: 302,
    headers: { location: tailUrl.pathname + tailUrl.search + tailUrl.hash },
  });
}

/** Stored-handle commit location for a SW-side 302 mint: the navset
    route, which the SW answers with 302 to the clean tail and a nav-store
    record. Null = no route key or a non-mintable destination; callers
    keep the NAVH path form. */
function navCommitLocation(dest: string, rootClientId?: string): string | null {
  const ns = buildNavSetUrl(dest, NAVH_TTL_MS, rootClientId);
  return ns ? ns.url : null;
}

export function navhCleanFromPrel(pathname: string, dest: string): string | null {
  const cut = pathname.indexOf(NAVP);
  if (cut < 0) return null;
  const parent = pathname.slice(0, cut);
  /* #383: a NAVH parent keeps its token lineage (host-root
     binding); a non-NAVH parent has no token, but the prel decode
     already resolved the full destination, so the fresh mint
     below still yields the readable handle form. */
  const token = parent.startsWith(NAVH + "/")
    ? parent.slice(NAVH.length + 1).split("/")[0] || null
    : null;
  let u: URL;
  try {
    u = new URL(dest);
  } catch {
    return null;
  }
  /* Injector phase 2: with queryRoutes on, the clean form rides the
     query shape (<real path>?<real query>&zlNavh=<token>) so the
     reloaded document owns a natively readable pathname - the same
     mint the zl:navHandle verb uses. A mint-refused collision
     (engine-internal path) or missing route key falls through to the
     NAVH path form below; the #383 fail-closed contract is intact. */
  /* Stored-handle transport: the clean form rides the navset mint
     route (clean tail + nav-store record), never a token in the
     committed URL. Mint-refused collision or missing route key falls
     through to the NAVH path form below; the #383 fail-closed
     contract is intact. */
  if (queryRoutesEnabled()) {
    const ns = navCommitLocation(
      dest,
      token ? decodeNavHandleRoot(token) ?? undefined : undefined,
    );
    if (ns !== null) return ns;
  }

  /* #385: mint a FRESH handle for the clean form: the parent token
     can be past its TTL at reload time, and a reused token inherits
     the expiry, so the redirected navigation would 404 one hop
     later. The fresh token carries the same destination and the
     parent's host-root binding; a failed mint (no route key) keeps
     the parent token - a short-lived clean URL still beats parking
     on the opaque prel form. */
  const fresh = encodeNavHandle(
    dest,
    NAVH_TTL_MS,
    token ? decodeNavHandleRoot(token) ?? undefined : undefined,
  );
  const use = fresh ?? token;
  /* #383: no parent token and no mintable key: keep the prel
     decode (null) rather than guessing a clean form. */
  if (!use) return null;
    /* #202: surplus leading slashes are percent-escaped in the visible
     path exactly like buildNavHandleUrl, so the clean form decodes
     back through the same seam. */
  const path =
    u.pathname === "/"
      ? ""
      : u.pathname.replace(/^\/(\/+)/, (_s: string, run: string) => "/" + "%2F".repeat(run.length));
  /* #543: a destination that still carries a fragment keeps it on the
     clean form; it rides the committed URL only, the same contract
     as buildNavHandleUrl. */
  return NAVH + "/" + use + path + u.search + u.hash;
}
/* #535: a service-worker restart wipes the in-memory context map
   while every proxied page it served stays open. The page's next
   same-origin relative request arrives with a client id this fresh
   worker has never seen; with the referrer stripped (a no-referrer
   document, a SharedWorker that never had referrer semantics) the
   recovery chain recovers nothing and the honest 404 strands a live
   page. The fetch event carries the recovery key: the
   browser-committed client URL, readable for every client this
   worker controls and decodable only when engine-shaped. Rehydrate
   the client's context from it once, on the first miss, then let the
   ordinary resolution chain run. Fail-closed by construction: a
   client URL that does not decode to an http(s) engine route (a
   blob: worker client, the landing page) yields no context, so
   those requests keep the honest error. The referrer survives
   below this seam as the compatibility hint it already was. */
export async function rehydrateClientContext(
  clientId: string | undefined,
): Promise<VirtualContext | undefined> {
  if (!clientId) return undefined;
  const known = contextOf(VCTX, clientId);
  if (known) return known;
  let client = null as null | Awaited<ReturnType<typeof self.clients.get>>;
  try {
    client = await raceBoot(
      self.clients.get(clientId),
      "virtual context rehydrate client lookup",
      PRE_DEADLINE_BOUND_MS,
    );
  } catch {
    /* boot-deadline miss: no context, the caller keeps the honest error */
    return undefined;
  }
  if (!client || !client.url) return undefined;
  /* #611: a restarted worker must also restore the client's surface
     class: the pane's committed client URL is itself the minted
     handle shape, so the same shape oracle that stamped the context
     at serve time restores it here. */
  let surface = false;
  try {
    surface = handleRouteShaped(new URL(client.url));
  } catch {
    surface = false;
  }
  /* #708 run 12: a nested client (frameType "nested" - the
     CheckConnection iframe class) rehydrates as a subframe so the
     tiered nav-realm pass can skip it instead of poisoning the
     pool. Same cast shape as the cdn-cgi arm's frameType read. */
  const subframe = (client as unknown as { frameType?: string }).frameType === "nested";
  /* #708 run 21: the #611 shape restores the Sec-Fetch class, not
     the nav-realm tier's keep class. The browsing-surface vouch
     rides the committed token's rootClientId (expired decode
     permitted - the sign-in flow outlives the 120s token TTL): a
     host-side root (the #41 shell mint) or a dead continuation
     root of a vouched zl:mint propagation vouches; a rootless page
     mint (the widget class) fails closed. Budget-bounded: a wedged
     lookup costs the tier the pane entry, never the request its
     latency bound. */
  let rehydrateVouched = false;
  if (surface) {
    try {
      rehydrateVouched = await vouchesBrowsingSurface(
        VCTX,
        self.clients,
        new Promise((resolve) => setTimeout(resolve, VOUCH_SURFACE_BUDGET_MS)),
        decodeQueryHandle(new URL(client.url), { expired: true })?.rootClientId,
        undefined,
        self.location.origin,
      );
    } catch {
      rehydrateVouched = false;
    }
  }
  let ctx = establishFromClientUrl(VCTX, clientId, client.url, decodeClientUrl, surface, subframe, rehydrateVouched);
  /* #313/#739: a clean-URL pane (#731) commits at the real path on the
     engine origin, so no codec route decodes its client URL and the
     rehydrate above installs nothing: after a worker replacement the
     pane stayed context-less, its embedsync handshake (zl:getEmbedder,
     re-armed by controllerchange) failed closed, and the shell could
     attribute none of its post-restart events. The nav store holds the
     durable answer: the client-scoped record minted at commit time
     names the target origin, composed and MAC-verified here through
     decodeCommittedHandle exactly as the request path verifies it.
     Fail-closed: no record, or a token no held key verifies, installs
     nothing and the caller keeps the honest error. */
  let viaNavStore = false;
  if (!ctx) {
    try {
      const cu = new URL(client.url);
      const rec = await navGet(clientId, cu);
      const committed = rec ? decodeCommittedHandle(cu, rec.token) : null;
      if (committed) {
        /* #708 run 21: the record's rootClientId is the same vouch
           source the query-handle rehydrate uses, so the
           browsing-surface class survives the restart too. */
        let rootVouched = false;
        try {
          rootVouched = await vouchesBrowsingSurface(
            VCTX,
            self.clients,
            new Promise((resolve) => setTimeout(resolve, VOUCH_SURFACE_BUDGET_MS)),
            committed.rootClientId,
            undefined,
            self.location.origin,
          );
        } catch {
          rootVouched = false;
        }
        ctx = establishContext(VCTX, clientId, committed.destination, "window", surface, subframe, rootVouched);
        viaNavStore = ctx !== null;
      }
    } catch {
      /* fail closed: a broken record installs nothing */
    }
  }
  /* #831: a rehydrated context also settles a pending navigation waiter */
  settleVctxPending(clientId, ctx);
  if (!ctx) return undefined;
  capContexts(VCTX, VCTX_CAP);
  const rtid = DIAG.trace(clientId);
  DIAG.emit({
    traceId: rtid,
    requestId: rtid,
    category: "SERVICE_WORKER",
    severity: "info",
    stage: "REQUEST_INTERCEPTED",
    message: viaNavStore
      ? "virtual context rehydrated from the nav-store committed-handle record after a worker restart (#313)"
      : "virtual context rehydrated from the browser-committed client URL after a worker restart (#535)",
    url: ctx.currentUrl,
  });
  return ctx;
}

/** #714 gsign-b8: the SW-side virtual-path channel for the /_/bscframe
    sentinel document. The sentinel realm's parent pane is cross-origin
    to it, so the bootstrap's __zlAnc stand-in cannot read the parent's
    __zl view; the worker knows the parent's virtual URL at serve time
    (the parent client's VirtualContext, the same worker-recovered
    truth the zl:getVirtualOrigin lane uses - never a page-supplied
    claim) and hands the hostless path+query (the #144 vpath shape)
    to the init splice. Parent lookup: the initiating client's own
    context first, then the #611 referrer-matched window-client scan.
    Fail-closed: unknown parent returns undefined and the stand-in
    keeps the native parent path. Scoped: callers invoke this only for
    the SW-marked bscframe sentinel document of a gated site. */
async function sentinelAncPath(e: FetchEvent): Promise<string | undefined> {
  try {
    const direct = contextOf(VCTX, e.clientId)?.currentUrl;
    if (direct) return hostlessPath(direct) || undefined;
    if (e.request.referrer) {
      const wins = await raceBoot(self.clients.matchAll({ type: "window" }), "sentinel ancestor parent scan", PRE_DEADLINE_BOUND_MS);
      const parent = wins?.find((c) => c.url === e.request.referrer);
      if (parent) {
        const pctx = contextOf(VCTX, parent.id) ?? (await rehydrateClientContext(parent.id));
        if (pctx?.currentUrl) return hostlessPath(pctx.currentUrl) || undefined;
      }
    }
  } catch {
    /* fail closed: no parent context, no payload */
  }
  return undefined;
}

/** Last-resort virtual home for a same-origin path issued by a child realm
    of a proxied page that has no context of its own (blob: challenge
    iframes/workers - the CF challenge platform's runtime shape). The host
    shell (a top-level window parked on a non-engine path like "/?url=...")
    is explicitly NOT a fallback target: its same-origin requests are the
    embedder's own assets and must keep the #101 passthrough to dist.
    Returns null on unknown client, shell client, no open proxied window,
    an AMBIGUOUS set of window contexts (more than one upstream origin,
    #687 - never route a context-less realm to another tab's site), or
    a method or path outside the GET /cdn-cgi/ challenge rescue (#695), or
    any error - every failure keeps the honest passthrough. */
async function fallbackRealmDest(
  clientId: string | undefined,
  url: URL,
  method: string,
): Promise<string | null> {
  /* #695: the fallback is the challenge-platform rescue arm, nothing
     wider. "Unambiguous" is computed over a VOLATILE map: the worker
     restart wipes it and rehydration is per-client on the client's own
     request (an idle tab restores nothing), and the shared 256-entry
     cap mixes worker contexts in, so a page can flood worker routes
     to evict its own older window context while the victim's newer
     one survives. Either way a context-less blob realm can meet a
     single victim context at request time, and the resolved dest
     carries the victim's jar. A tie the map cannot vouch for must
     never grant capability: GET on /cdn-cgi/ (the challenge shapes
     this arm exists for), fail closed otherwise. */
  if (method !== "GET") return null;
  if (!url.pathname.startsWith("/cdn-cgi/")) return null;
  if (!clientId) return null;
  let client = null as null | Awaited<ReturnType<typeof self.clients.get>>;
  try {
    client = await raceBoot(
      self.clients.get(clientId),
      "realm fallback client lookup",
      PRE_DEADLINE_BOUND_MS,
    );
  } catch {
    return null;
  }
  if (!client || !client.url) return null;
  try {
    if (client.type === "window") {
      const cu = new URL(client.url, self.location.origin);
      const frameType = (client as unknown as { frameType?: string }).frameType;
      if (frameType === "top-level" && cu.origin === self.location.origin && !isEnginePath(cu.pathname))
        return null; /* the host shell: passthrough stays */
    }
    /* #687: only an UNAMBIGUOUS window home may serve as the fallback -
       with live window contexts on more than one origin (two proxied
       tabs on different sites) the realm cannot be attributed to any of
       them, so null keeps the #101 passthrough instead of routing the
       realm to the other tab's site (and its jar cookies) upstream. */
    const last = unambiguousWindowContext(VCTX);
    if (!last) return null;
    const dest = new URL(url.pathname + url.search, last.currentUrl).href;
    if (!/^https?:$/.test(new URL(dest).protocol)) return null;
    return dest;
  } catch {
    return null;
  }
}
/** #709 diagnostics: a raw JS error thrown from engine code (the
    live incident: TypeError: t is not iterable at the origin root,
    no site named) carries its throw site only in the stack head.
    Record it next to the message in the failure rings; the page
    reason stays the redacted message alone. Bounded so a stack-heavy
    reason cannot grow the ring row. */
const errDetail = (err: unknown): string => {
  const head =
    err instanceof Error && err.stack
      ? err.stack.split("\n").slice(1, 4).join(" | ")
      : "";
  return head ? String(err) + " | " + head : String(err);
};

/** #709: a passthrough request is the browser's own, never the
    engine's. When its native fetch fails (a deploy swap resetting
    the connection before the first response byte), the failure must
    surface as the honest network error, not as an engine-authored
    page: the navigation catch turns a thrown failure into the
    standalone error document, which replaces the embedder's app
    shell at its own origin for real users (live: the pin-192 swap,
    the lobsterbrowse root, issue #709). Response.error() answers
    exactly what the browser would have shown with no worker at
    all. */
const passthroughFetch = (req: Request): Promise<Response> =>
  fetch(req).catch(() => Response.error());

/** #708: every error response the worker answers before any transport
    dispatch leaves a ring row with the failing stage and a trace id
    the DIAG failure joins on - the pin-191 dead-POST class (net::ERR_FAILED
    page-side, no upstream row, no err row) was invisible in the KDL
    network export because this seam only reported to DIAG. Record only;
    it never changes request behavior. */
function rowPreDispatchFail(
  e: FetchEvent,
  url: URL,
  stage: string,
  status: number,
  err: unknown,
): string {
  const traceId = DIAG.trace(e.resultingClientId || e.clientId);
  netLogPush({
    method: e.request.method,
    traceId,
    path: url.pathname + url.search,
    dest: url.href,
    status,
    rtype: classifyRtype(reqDest(e.request), ""),
    ms: 0,
    bytes: -1,
    err: errDetail(err),
    verdict: "engine: pre-dispatch failure: " + stage,
    transport: "engine",
    detail: { internalUrl: url.pathname + url.search, ttfb: 0 },
  });
  return traceId;
}

function navOutcome(
  e: FetchEvent,
  url: URL,
  status: number,
  category: ErrorCategory,
  text: string,
): Response {
  const traceId = DIAG.trace(e.resultingClientId || e.clientId);
  netLogPush({
    method: e.request.method,
    traceId,
    path: url.pathname + url.search,
    dest: url.href,
    status,
    rtype: classifyRtype(reqDest(e.request), ""),
    ms: 0,
    bytes: -1,
    err: text,
    verdict: "engine: navigation strand",
    transport: "engine",
    detail: { internalUrl: url.pathname + url.search, ttfb: 0 },
  });
  if (e.request.mode === "navigate") {
    return new Response(
      errorPage({
        route: url.pathname + url.search,
        category,
        engineVersion: ZEOLITE_VERSION,
        reason: text,
        traceId,
        status,
      }),
      { status, headers: { "content-type": "text/html; charset=utf-8" } },
    );
  }
  return new Response(text, { status, headers: { "content-type": "text/plain" } });
}

function ghosteryRedirectResponse(
  redirect: GhosteryRedirect,
  credentials: string,
  method: string,
): Response {
  const rawType = redirect.contentType;
  const validType =
    rawType.length <= 256 &&
    /^[\w!#$&^_.+-]+\/[\w!#$&^_.+-]+(?:\s*;\s*[\w!#$&^_.+-]+=(?:[\w!#$&^_.+-]+|"[^"\r\n]*"))*$/.test(rawType);
  const headers = new Headers({
    "content-type": validType ? rawType : "text/plain; charset=utf-8",
    "cache-control": "no-store",
  });
  applyEngineCors(headers, self.location.origin, credentials);
  return new Response(method === "HEAD" ? null : redirect.body, { status: 200, headers });
}

/* #82: the engine's fetch entry point. The entrypoint (sw.ts)
   registers this directly on the fetch event. respondWith is armed
   here, not in the entrypoint, because the lifecycle needs
   clientId / resultingClientId alongside the request, and the
   synchronous passthrough checks (opaque schemes, the wisp
   endpoint, extension routes) run before respondWith is armed -
   the old listener's exact shape, one module away. */
let jarPruneTicks = 0;
let jarPruneInFlight = false;

/* Exported for the #366 prune-options regression test only. */
/* #537: page-created blob workers never reach this handler as script
   loads (Chromium serves blob: worker scripts from the blob store,
   no fetch event), so the page bootstrap wraps them: it inlines the
   original blob source behind an importScripts()/import() of the
   /zl-bw/ engine route, and the branch in the fetch handler below
   serves the prelude with the creating page's site token and
   virtual base baked into the head. The token carries page-known
   data only (the opaque site token and the page's own virtual
   URL), never an engine secret; a malformed token fails closed. */
/* #580: Google-class error-beacon endpoints. A page's own error
   pipeline reports through fetch/XHR beacons (httpservice/retry/jserror,
   gen_204 with an err= parameter) - invisible to the console hook, so
   a session whose error pipeline is firing still exports "0 errors".
   The classifier is deliberately narrow (the two observed shapes
   only); the fetch seam emits one diagnostic per beacon hit so an
   export shows the page's own error signal next to the console
   hook's silence. */
export function isErrorBeaconUrl(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.pathname === "/jserror" || u.pathname.endsWith("/jserror")) return true;
  if (u.pathname === "/gen_204" || u.pathname.endsWith("/gen_204")) {
    for (const [k, v] of u.searchParams) {
      if (k === "err" && v !== "") return true;
    }
  }
  return false;
}

export function zlBwTokenParse(search: string): { s: string; b: string } | null {
  let raw: string | null = null;
  try {
    raw = new URLSearchParams(search).get("c");
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const t = JSON.parse(raw) as { s?: unknown; b?: unknown };
    if (typeof t.s !== "string" || typeof t.b !== "string" || !t.s || !t.b) return null;
    return { s: t.s, b: t.b };
  } catch {
    return null;
  }
}

export function zlBwHead(prefix: string, site: string, base: string): string {
  return (
    "self.__ZL_PREFIX__=" + JSON.stringify(prefix) + ";\n" +
    "self.__ZL_SITE__=" + JSON.stringify(site) + ";\n" +
    "self.__ZL_WORKER_BASE__=" + JSON.stringify(base) + ";\n"
  );
}

/* ---- #552: streaming response transforms (engine-owned guards) ---
   The interception response kind may declare a streaming transform
   (intercept.ts InterceptStreamTransform). The engine wraps the
   plugin pipe in two guards it owns:
   - the upstream guard counts raw bytes entering the plugin pipe: a
     known content-length over the declared cap never enters it (the
     caller serves the raw body untouched, fail open), and an
     unknown-length body that crosses the cap mid-flight errors the
     whole pipe (the page sees an aborted body, never a corrupted
     raw-and-transformed mixture);
   - the downstream guard errors the pipe when the plugin misses its
   declared first-output deadline (a stalling transform becomes a
   network-error-shaped failure, not a hang).
   Everything else is native pipeThrough semantics: backpressure
   reaches upstream unchanged, a page-side cancel propagates back, an
   upstream error propagates forward. Exported for the regression
   tests. */
export interface ZlStreamGuards {
  upstream: TransformStream<Uint8Array, Uint8Array>;
  downstream: TransformStream<Uint8Array, Uint8Array>;
}

export function zlStreamGuards(
  maxBytes: number,
  firstOutputMs?: number,
): ZlStreamGuards {
  let seen = 0;
  let firstOutput = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let downstreamController: TransformStreamDefaultController<Uint8Array> | null =
    null;
  const kill = (message: string): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    try {
      downstreamController?.error(new Error(message));
    } catch {
      /* already closed: nothing to fail */
    }
  };
  const upstream = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      seen += chunk.byteLength;
      if (seen > maxBytes) {
        kill("zl: stream transform over the declared maxInputBytes");
        controller.error(
          new Error("zl: body over the declared transform cap"),
        );
        return;
      }
      if (timer === null && !firstOutput && firstOutputMs !== undefined) {
        timer = setTimeout(
          () => kill("zl: stream transform missed the first-output deadline"),
          firstOutputMs,
        );
      }
      controller.enqueue(chunk);
    },
  });
  const downstream = new TransformStream<Uint8Array, Uint8Array>({
    start(controller) {
      downstreamController = controller;
    },
    transform(chunk, controller) {
      if (!firstOutput) {
        firstOutput = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
      }
      controller.enqueue(chunk);
    },
    flush() {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },
  });
  return { upstream, downstream };
}

export function scheduleJarClientPrune(): void {
  if (++jarPruneTicks % 128 !== 0 || jarPruneInFlight) return;
  jarPruneInFlight = true;
  void self.clients
    /* #366: the matchAll default type is "window", which would leave
       worker and shared-worker clients out of the live set and prune
       their jar-root bindings every 128 fetches; "all" counts them. */
    .matchAll({ includeUncontrolled: true, type: "all" })
    .then((clients) => pruneJarClients(new Set(clients.map((client) => client.id))))
    .catch(() => undefined)
    .finally(() => { jarPruneInFlight = false; });
}

/* #819: speculative subresource prefetch during HTML streaming. The
   rewriter drains emitted engine routes per chunk into a per-document
   sink (prefetch.ts); each admitted route is policy-checked here (block
   rules first, credentials second, the same gates the real request
   faces) and then driven through handleFetch with a synthetic GET so
   the cached copy is shaped exactly like the real subresource
   request's. Every verdict gets a netlog row. */
function prefetchDispatch(ctx: {
  clientId?: string;
  initiator?: string;
  keepAlive: (p: Promise<unknown>) => void;
}): (routeUrl: string, destKind: string, sink: PrefetchSink) => void {
  return (routeUrl, destKind, sink) => {
    void (async () => {
      const verdict = (v: string, dest: string): void => {
        netLogPush({ clientId: ctx.clientId, method: "GET", path: routeUrl, dest, status: 0, ms: -1, bytes: -1, rtype: "PREFETCH", verdict: v });
      };
      let u: URL;
      try { u = new URL(routeUrl, self.location.origin); } catch { return; }
      /* #296 class: script-src split routes decode only via recoverPath. */
      const route = decodePath(u.pathname) ?? recoverPath(u.pathname);
      const dest = route ? mergeRouteSearch(route, u.search) : "";
      if (!route || !/^https?:\/\//i.test(dest)) { verdict("skip:engine-route", dest); return; }
      const rtype = (destKind === "modulepreload" ? "script" : classifyRtype(destKind, "").toLowerCase()) as ResourceType;
      if ((await applyRules(await loadRules(), dest, rtype, ctx.initiator)).action === "block") {
        verdict("skip:blocked", dest);
        return;
      }
      /* #179 twin: a credential-bearing prefetch must never populate
         the shared page cache. */
      if (requestHasCredentials(new Request(u.href), dest, ctx.clientId)) { verdict("skip:credentials", dest); return; }
      if (sink.full()) { verdict("skip:full", dest); return; }
      verdict("prefetch", dest);
      /* destination is not in this TS lib's RequestInit; the browser
         accepts any string at runtime (modulepreload included). */
      const req = new Request(u.href, {
        method: "GET",
        destination: destKind,
        credentials: "include",
        headers: ctx.initiator ? { [REQUEST_INITIATOR_HEADER]: ctx.initiator } : undefined,
      } as RequestInit);
      const keep: Promise<unknown>[] = [];
      const ev = {
        request: req,
        clientId: ctx.clientId ?? "",
        resultingClientId: "",
        respondWith: (r: Response | Promise<Response>) => {
          const p = Promise.resolve(r);
          keep.push(p);
          ctx.keepAlive(p);
          void p.then((resp) => {
            const len = Number(resp.headers.get("content-length") ?? NaN);
            if (Number.isFinite(len)) sink.reportBytes(len);
            /* Drain the served body in the background: the pipeline
               stored its own copy; this keeps the synthetic response
               stream from stalling the worker. */
            void resp.arrayBuffer().catch(() => {});
          }, () => {});
        },
        waitUntil: (p: Promise<unknown>) => { keep.push(p); ctx.keepAlive(p); },
      } as unknown as FetchEvent;
      handleFetch(ev);
      await Promise.allSettled(keep);
    })().finally(() => sink.release());
  };
}

/* #819: one prefetch sink per served document. */
function prefetchSinkFor(e: FetchEvent, initiator?: string): PrefetchSink {
  return makePrefetchSink(e.request.url, prefetchDispatch({
    clientId: e.clientId,
    initiator,
    keepAlive: (p) => e.waitUntil(p),
  }));
}

export function handleFetch(e: FetchEvent): void {
  const url = new URL(e.request.url);
  /* Stored-handle mint route (#714 run-25 conviction, #728 residual):
     /zlsw/navset?h=<token>&u=<b64u clean tail>. The SW answers it itself
     with one same-origin 302 to the clean tail and records the handle in
     its nav store under the navigating client. A cookie transport is
     unreadable here - Chromium never exposes the Cookie header to a SW
     fetch handler, and Set-Cookie on a respondWith response is ignored
     (both verified on this machine) - so the token lives in the store,
     never in a committed page-visible URL. */
  if (url.pathname === NAVSET_PATH) {
    e.respondWith(navsetRedirect(e, url));
    return;
  }
  /* #831: a document or worker-script navigation creates its client;
     arm a pending context promise now so subresources racing the serve
     await the establish seam instead of falling to the referrer
     ladder. */
  if (e.request.mode === "navigate" || isWorkerDestination(e.request.destination)) {
    armVctxPending(e.resultingClientId || e.clientId);
  }
  /* Stored-handle transport: the nav handle for a clean committed URL
     is looked up in the nav store (client + path/search key). */
  let stTok = navGetSync(e.clientId || e.resultingClientId || "", url)?.token ?? null;
  let cookieClientId = inheritJarClient(
    e.clientId || undefined,
    e.resultingClientId || undefined,
    stTok !== null ? NAVH + "/" + stTok : url.href,
  );
  async function recoverJarClientRoot(): Promise<void> {
    if (!e.clientId || jarClientHasRoot(e.clientId)) return;
    try {
      const sourceClient = await self.clients.get(e.clientId);
      if (sourceClient) {
        cookieClientId = inheritJarClient(
          e.clientId,
          e.resultingClientId || undefined,
          stTok !== null ? NAVH + "/" + stTok : sourceClient.url,
        );
        try {
          const sourceUrl = new URL(sourceClient.url);
          if (
            !jarClientHasRoot(e.clientId) &&
            (isEnginePath(sourceUrl.pathname) ||
              sourceUrl.pathname.startsWith(NAVH + "/") ||
              /* Injector phase 2: a query-shape client is proxied. */
              queryHandleToken(sourceUrl.search) !== null ||
              /* Stored-handle transport: a stored handle marks the
                 client proxied too. */
              stTok !== null)
          ) markJarClientUnbound(e.clientId);
        } catch {
          /* An unparseable client URL cannot establish a proxied root. */
        }
        /* #366: a worker client whose owner root cannot be established
           (an opaque blob worker script carries neither an engine path
           nor a NAVH handle) would otherwise fall back to the shared
           default jar and read or write cookies across profiles. Fail
           closed while any session profile is active: the client rides
           the cookie-free unbound namespace until its host rebinds it. */
        const ctype = (sourceClient as { type?: string }).type;
        if (
          (ctype === "worker" || ctype === "sharedworker") &&
          !jarClientHasRoot(e.clientId) &&
          anySessionProfileActive()
        ) {
          markJarClientUnbound(e.clientId);
        }
      }
    } catch {
      /* No client URL means no recoverable NAVH root; the jar seam
         keeps the existing default-profile behavior for that client. */
    }
  }
  scheduleJarClientPrune();
  /* 1.5 Silicide: opaque schemes (blob:, data:, about:) are browser-native
     and never engine routes: createObjectURL media, blob workers and
     generated downloads pass through untouched. Checked before the
     origin test: their origin is "null" or a foreign blob origin, and
     they stay browser-owned in every case. */
  if (isOpaqueUrl(url)) {

    /* #171: opaque WORKER scripts still execute engine-prepended
       prelude bytes, so their realm is engine-shaped; without a baked
       site token the worker's indexedDB/caches/BroadcastChannel stay
       raw (unscoped). Derive the creating page's site identity from
       the creating client and bake it into the prelude head. Every
       other opaque request stays browser-owned, as before. */
    if (!isWorkerDestination(e.request.destination) || e.request.method !== "GET") return;
    e.respondWith(
      (async () => {
        let site = "";
        try {
          const client = e.clientId ? await self.clients.get(e.clientId) : null;
          if (client) {
            const cu = new URL(client.url);
            site = siteToken(decodeClientUrl(cu) ?? recoverPath(cu.pathname) ?? "");
          }
        } catch { /* honest fallback: an empty token still isolates */ }
        const resp = await fetch(e.request);
        const ct = resp.headers.get("content-type") ?? "";
        const bb = await withLargeBodyGate(resp, () => boundedBody(resp.body));
        const head =
          "self.__ZL_PREFIX__=" + JSON.stringify(currentPrefix()) + ";\n" +
          "self.__ZL_SITE__=" + JSON.stringify(site) + ";\n" +
          (await workerPrelude()) +
          "\nself.__zlPreludeInit&&self.__zlPreludeInit(" + JSON.stringify(encodeDestLegacy(e.request.url) ?? "") + ");\n";
        /* #456: an over-cap worker body streams through; the prelude
           still prepends (the runtime seams must hold). */
        if (bb.over) {
          return new Response(passthroughStream(new TextEncoder().encode(head), bb.head, bb.rest), {
            status: resp.status,
            headers: { "content-type": utf8ContentType(ct) },
          });
        }
        return new Response(head + decodeBody(bb.bytes.buffer as ArrayBuffer, ct), {
          status: resp.status,
          headers: { "content-type": utf8ContentType(ct) },
        });
      })().catch(
        (err: unknown) => {
          /* the prelude/asset seam must answer honestly like the
             extension branches: a rejected respondWith is a hard
             network error for the worker script */
          rowPreDispatchFail(e, url, "worker prelude", 502, err);
          return new Response("zeolite: worker prelude failed: " + String(err), {
            status: 502,
            headers: { "content-type": "text/plain" },
          });
        },
      ),
    );
    return;
  }
  /* Issue #34: cross-origin http(s) requests from controlled pages are
     engine work, not browser work. Every subresource a controlled page
     issues reaches this handler - only navigations are scope-bound, and
     those escapes are the #28 class - so answering the request here
     closes the whole browser-direct class (parser-inserted markup,
     CSS url(), srcset, runtime element properties, fetch/XHR,
     EventSource, sendBeacon, workers) with no page-side hook at all.
     The pipeline below serves the request through the transport, so
     the browser never talks to the target. Only requests from proxied
     documents are engine work; the embedder app's own pages keep the
     direct passthrough (see classifyForeign). */
  const foreign = url.origin !== self.location.origin;
  if (!foreign) {
    if (url.pathname.startsWith("/wisp/")) return; // transport endpoint: passthrough
    /* #537: blob-worker prelude route (see zlBwTokenParse). The
       request is a worker's importScripts()/import() of an engine
       route; the token carries the creating page's site and virtual
       base. Fail closed on anything malformed. */
    if (url.pathname === "/zl-bw/") {
      const tok = zlBwTokenParse(url.search);
      if (!tok) {
        rowPreDispatchFail(e, url, "blob-worker token", 404, "bad blob-worker token");
        e.respondWith(new Response("zeolite: bad blob-worker token", { status: 404, headers: { "content-type": "text/plain" } }));
        return;
      }
      e.respondWith(
        (async () => {
          if (engineReady) await raceBoot(engineReady, "blob-worker prelude");
          /* The token base is whatever the creating context could
             see: a virtual URL (late markers, nested parents) or its
             own engine route (an early page bootstrap, before the
             virtual-origin marker lands). Decode engine routes to the
             virtual URL so both shapes give the worker the same base. */
          let base = tok.b;
          try {
            const bu = new URL(tok.b, self.location.origin);
            if (bu.origin === self.location.origin) base = decodeClientUrl(bu) ?? tok.b;
          } catch { /* keep the token base as-is */ }
          return new Response(
            zlBwHead(currentPrefix(), tok.s, base) +
              (await workerPrelude()) +
              "\nself.__zlPreludeInit&&self.__zlPreludeInit(" +
              JSON.stringify(encodeDestLegacy(e.request.url) ?? "") +
              ");\n",
            { status: 200, headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" } },
          );
        })().catch(
          (err: unknown) => {
            /* same honesty as the opaque-worker branch above: a failed
               prelude asset answers the worker script with an error
               response, never a rejected respondWith */
            rowPreDispatchFail(e, url, "blob-worker prelude", 502, err);
            return new Response("zeolite: blob-worker prelude failed: " + String(err), {
              status: 502,
              headers: { "content-type": "text/plain" },
            });
          },
        ),
      );
      return;
    }
        /* Extension routes: web-accessible resources and extension pages
       (/zl-ext/, #40) and the content-script bridge + declared
       script files (/zl-cs/). */
    if (url.pathname.startsWith(EXT_ROUTE) || url.pathname.startsWith(CS_ROUTE)) {
      e.respondWith(
        (async () => {
          /* Restart-safe: extension serving needs the restored
             registry (a restarted worker boots with none). */
          if (engineReady) await raceBoot(engineReady, "extension subsystem boot");
          /* #51: the requesting page destination, resolved like the
             #33 initiator (virtual context first, client URL decode
             as the fallback). Never page-supplied; when unknown the
             scoped-WAR gate inside getResource fails closed. */
          let pageUrl: string | null = null;
          try {
            const vctx = contextOf(VCTX, e.clientId);
            if (vctx) {
              pageUrl = vctx.currentUrl || null;
            } else if (e.clientId) {
              const client = await self.clients.get(e.clientId);
              if (client && client.url) {
                pageUrl = decodeClientUrl(new URL(client.url, self.location.origin));
              }
            }
          } catch {
            pageUrl = null;
          }
          return serveExtensionAsset(
            e.request,
            url,
            /* #40: extension-page access. Client ids are SW-observed
               FetchEvent fields, never page-supplied. */
            {
              /* #40: a navigation is mode "navigate"; the destination
                 field is the spec source (reqDest), because the
                 sec-fetch-dest header only appears when the browser
                 attaches Fetch Metadata, which browser-initiated and
                 popup navigations can lack (a live host window.open
                 to a minted page URL fell through to the WAR gate
                 because nav was computed false on a dest-less
                 request). */
              nav:
                e.request.mode === "navigate" ||
                reqDest(e.request) === "document",
              clientId: e.clientId || undefined,
              resultingClientId: e.resultingClientId || undefined,
              dest: reqDest(e.request),
              pageUrl,
            },
          );
        })().catch(
          (err) => {
            rowPreDispatchFail(e, url, "extension asset", 500, err);
            return new Response("zeolite: extension asset failed: " + String(err), {
              status: 500,
              headers: { "content-type": "text/plain" },
            });
          },
        ),
      );
      return;
    }
    /* #560: rooted extension pages (#40 sibling): a navigation whose
       URL carries zlExt for an extension the engine knows is served
       at the origin root (see extensions/serve). Engine /zl* routes
       can never be shadowed, and rootedPageGrant failing closed
       (null) means the request falls through to virtual handling
       untouched. */
    if (e.request.mode === "navigate" || reqDest(e.request) === "document") {
      const rooted = rootedPageGrant(e.request, url, e.clientId || undefined);
      if (rooted) {
        e.respondWith(
          (async () => {
            /* Restart-safe: like the /zl-ext/ branch above, a rooted
               page needs the restored extension registry. */
            if (engineReady) await raceBoot(engineReady, "extension subsystem boot");
            return serveRootedExtPage(rooted, e.resultingClientId || undefined);
          })().catch(
            (err) => {
              rowPreDispatchFail(e, url, "rooted extension page", 500, err);
              return new Response("zeolite: rooted extension page failed: " + String(err), {
                status: 500,
                headers: { "content-type": "text/plain" },
              });
            },
          ),
        );
        return;
      }
    }
  }
  /* Issue #17: the route classification below depends on the restored
     route shape, so it runs after routeReady. respondWith is armed
     synchronously before route classification: a cold-start fetch (restore still pending)
     must still be intercepted, not fall through to the origin with the
     default route shape. */
  let releaseGhosteryHold!: () => void;
  const ghosteryHold = new Promise<void>((resolve) => {
    releaseGhosteryHold = resolve;
  });
  /* The first matching request starts Ghostery's lazy Wisp list fetch,
     while continuing immediately under the local rules. Keep that
     background initialization alive after this response is returned. */
  e.waitUntil(ghosteryHold);
  const finishGhosteryHold = () => {
    const pending = ghosteryLoadInProgress();
    if (pending) void pending.then(releaseGhosteryHold, releaseGhosteryHold);
    else releaseGhosteryHold();
  };
  const responsePromise = (async () => {
      const bootTimes: string[] = [];
      const timeBoot = async <T>(name: string, task: Promise<T>): Promise<T> => {
        const started = Date.now();
        try {
          return await task;
        } finally {
          bootTimes.push(name + "=" + (Date.now() - started) + "ms");
        }
      };
      /* Route-key and cookie-profile snapshots are independent. Start
         them alongside legacy cleanup and the existing worker boot.
         Cookie identity is assigned only after both snapshots settle. */
      const legacyCacheReady = timeBoot(
        "legacy-cache",
        raceBoot(discardLegacyPageCache(), "legacy page cache discard", PRE_DEADLINE_BOUND_MS),
      );
      const engineBootReady = engineReady
        ? timeBoot("engine", raceBoot(engineReady, "engine boot"))
        : Promise.resolve(undefined);
      await Promise.all([
        timeBoot("route", routeReady),
        /* #249 class (sw torture): the jar-profile restore was the one
           pre-engine boot step without a bound - a hung Cache Storage
           open or match wedged every proxied fetch past the embedder
           timeout while every sibling step (legacy-cache, jar-root,
           engine, route) already rode raceBoot. Past the pre-engine
           deadline the fetch proceeds on the same fail-closed default
           an unreadable snapshot already uses: profiles unrestored,
           cookies off until the host rebinds. */
        timeBoot(
          "jar-profiles",
          raceBoot(jarProfilesReady(), "jar profile restore", PRE_DEADLINE_BOUND_MS),
        ),
      ]);
      cookieClientId = inheritJarClient(
        e.clientId || undefined,
        e.resultingClientId || undefined,
        url.href,
      );
      /* Root recovery needs the restored profile mapping. It can
         overlap legacy cleanup and the already-running worker boot. */
      await Promise.all([
        timeBoot(
          "jar-root",
          raceBoot(recoverJarClientRoot(), "jar client root recovery", PRE_DEADLINE_BOUND_MS),
        ),
        legacyCacheReady,
        engineBootReady,
      ]);
      if (!coldStartTimingRecorded) {
        coldStartTimingRecorded = true;
        DIAG.emit({
          category: "SERVICE_WORKER",
          severity: "info",
          message: "cold request startup: " + bootTimes.join(", "),
        });
      }
      /* Route computation. Three shapes reach this handler:
         - foreign-origin http(s) requests (#34): the whole URL is the
           destination. Only requests from proxied documents are
           engine work (classifyForeign gates on the requesting
           client's own URL); host-app traffic keeps the direct
           passthrough with the #30 telemetry row, and CORS preflights
           are answered by the engine for exactly what the page asked.
         - engine routes (isEnginePath): decode, then unwrap nested routes
           (the rewriter used to rewrap bound routes per pass, and older
           dists still emit /zl/<b64> chains bound to the target host).
         - everything else: engine assets pass through; other same-origin
           paths are escaped fetches from a rewritten page (finding 3):
           reroute them against the origin of the serving page. Issue #33:
           the requesting client's virtual context resolves first; the
           referrer decode survives as the compat fallback only. Neither
           resolves: passthrough. */
      let dest0: string | null;
      /* Issue #38: only an engine route encodes its destination
         WITHOUT the query (the query travels as the request's own
         search string). Every other shape - a foreign request's full
         URL, the nav marker target, a same-origin path resolved
         against the client's virtual context - is already a complete
         URL that carries its query. Appending url.search onto a
         complete URL doubled the query (the Anubis pass-challenge
         fetch carried it twice, joined by a literal "?"). */
      let routeCarriesQuery = false;
      /* Injector phase 2 (query-shape committed routes): a live
         zlNavh token decodes in the chain below like any route
         shape; an EXPIRED one on a GET navigation re-mints first (the
         #385 reload contract, mirrored from the NAVH branch). A
         garbage token takes neither arm: the ordinary chain below
         keeps its native behavior, so a host page that happens to
         carry the param name never breaks. */
      /* The stored token is MAC-verified by decodeCommittedHandle, same
         fail-closed rules as the query arm. If the worker restarted since
         the mint, hydrate the record from IndexedDB; if its token expired
         but still verifies, re-mint in place (#633 trust) so a clean-URL
         reload keeps working with nothing page-visible. */
      if (stTok === null) {
        stTok = (await navGet(e.clientId || e.resultingClientId || "", url))?.token ?? null;
      }
      if (stTok !== null && decodeNavHandle(stTok) === null) {
        const exp = decodeExpiredNavHandle(stTok);
        if (exp !== null) {
          const fresh = encodeNavHandle(exp.destination, NAVH_TTL_MS, exp.rootClientId);
          if (fresh !== null) {
            stTok = fresh;
            const cid0 = e.clientId || e.resultingClientId || "";
            navPut(cid0, url, { token: fresh, exp: Date.now() + NAVH_TTL_MS, root: exp.rootClientId, origin: exp.destination, at: Date.now() });
          }
        }
      }
      const qHandle =
        decodeQueryHandle(url) ?? (stTok !== null ? decodeCommittedHandle(url, stTok) : null);
      /* #611: the request rides a minted browsing-context handle (a
         NAVH route or a committed query route): the pane's own
         navigation re-driven by the navguard, an engine-minted
         popup, or a genuine subframe's own cross-origin link click
         (its navguard mints the same shape). The initiating
         client's surface class is the tiebreaker; the shape alone
         is deliberately not trusted. A cookie-carried handle counts
         too. */
      const reqMintedHandle = qHandle !== null || stTok !== null || url.pathname.startsWith(NAVH + "/");
      /* #708 run 21: the browsing-surface vouch for this request's
         establish seams - resolved once below, only for minted
         iframe-destination navigations, and shared by the serve seam
         and the redirect-hop re-establishment. Fail-closed default:
         a widget stamp (the #611 shape class above is never this). */
      let surfaceVouched = false;
      /* Route-shaped pathname: the path arm owns the URL and the
         expired re-mint below must never feed on a copied token
         either (its qFull would graft the route path onto the
         token origin). */
      const qTok =
        qHandle !== null || queryHandlePathShaped(url.pathname)
          ? null
          : queryHandleToken(url.search) ?? stTok;
      const qExp =
        qTok !== null && e.request.method === "GET" && e.request.mode === "navigate"
          ? decodeExpiredNavHandle(qTok)
          : null;
      if (qExp !== null) {
        /* the expired payload names the origin only; the real path
           and query are the committed URL itself minus the token
           param (byte-faithful raw strip, same as the codec) */
        const qRaw = url.search.startsWith("?") ? url.search.slice(1) : "";
        const qRest = qRaw.split("&").filter((p) => p !== NAVQ_PARAM + "=" + qTok);
        /* #410: the committed path may carry the builder-escaped
           leading-slash run; restore it so the re-minted handle rides
           the real destination bytes. */
        const qFull =
          qExp.destination +
          restoreLeadingSlashes(url.pathname) +
          (qRest.length > 0 ? "?" + qRest.join("&") : "");
        /* Stored-handle transport: re-mint through the navset route; the SW
           302s to the clean tail and refreshes the nav-store record.
           Never a token in a committed URL. */
        const qFresh =
          navCommitLocation(qFull, qExp.rootClientId) ?? buildNavHandleUrl(qFull, NAVH_TTL_MS);
        if (qFresh) {
          const qtid = DIAG.trace(e.resultingClientId || e.clientId);
          netLogPush({
            method: e.request.method,
            traceId: qtid,
            path: url.pathname + url.search,
            dest: qFull,
            status: 302,
            rtype: classifyRtype(reqDest(e.request), ""),
            ms: 0,
            bytes: 0,
            verdict: "engine: expired query handle re-minted",
            transport: "engine",
            detail: { internalUrl: qFresh, ttfb: 0 },
          });
          return new Response(null, { status: 302, headers: { location: qFresh } });
        }
        /* a verified expiry that cannot re-mint (route key degraded)
           strands like the NAVH class - never a guess */
        return navOutcome(e, url, 404, "route", "zeolite: bad or expired query handle");
      }
      /* #416 slice 1: the shell navigation lockdown. A proxied page
         hijacking the top window navigates the host UI document
         itself, and the fetch spec makes that visible here: the
         initiator (clientId) is the nested pane, while the client
         being REPLACED (replacesClientId) is the shell window. Only
         the host app itself can change the shell URL: its own
         navigations have replaced == initiator (or no initiator at
         all, address bar and reloads), and both fail the gate
         below. A GET document navigation whose initiator is a
         nested pane and whose replaced client provably IS a
         same-origin top-level shell document ("/" or "/index.html")
         never serves: it aborts with Response.error() (the shell
         document and its URL stay intact) and the decoded
         destination is posted to the shell, which reopens it as a
         new in-app tab. Fails closed: a pane's own navigation and a
         popup serve as today, a nested or auxiliary replaced client
         is not the shell, and a client the clients API cannot
         resolve fails open. Honest residual classes keep their
         ladder behavior and are never guessed into a tab: POST
         hijacks (an abort loses the body), engine assets (the
         asset branch returns earlier), undecodable routes (404
         stays 404), and the early 302 cleanup hops (they redirect
         and re-enter, recaptured on the follow-up navigation). */
      const shellHijack = async (destUrl: string): Promise<Response | null> => {
        /* the pinned lib types predate replacesClientId, so it is read
        through a widened FetchEvent: same field, typecheck clean. */
        const replacesRaw = (e as FetchEvent & { replacesClientId?: string })
          .replacesClientId;
        /* #416 follow-up: a retest capture escaped with no gate row at
           all, so the discriminating inputs (which client initiated,
           which client the geometry claims gets replaced) never reach
           a KDL export. Every navigate-document consultation now
           records one evidence row: the two opaque client ids and
           the decision, embedded in the verdict (exporters print
           verdicts verbatim). Subresource consultations stay
           unlogged: the first check below rejects them without any
           client lookup. */
        const gateLog = (dec: string): void => {
          const rid =
            typeof replacesRaw !== "string"
              ? "undef"
              : replacesRaw === ""
                ? "empty"
                : replacesRaw === e.clientId
                  ? "eq-cid"
                  : replacesRaw;
          netLogPush({
            method: e.request.method,
            traceId: DIAG.trace(e.resultingClientId || e.clientId),
            path: url.pathname + url.search,
            dest: destUrl,
            status: 0,
            rtype: classifyRtype(reqDest(e.request), ""),
            ms: -1,
            bytes: -1,
            verdict:
              "escape-gate cid=" +
              (e.clientId || "none") +
              " rid=" +
              rid +
              " dec=" +
              dec,
            transport: "engine",
            detail: { internalUrl: url.href, ttfb: -1 },
          });
        };
        if (
          e.request.mode !== "navigate" ||
          e.request.destination !== "document" ||
          e.request.method !== "GET"
        ) {
          return null;
        }
        if (
          !e.clientId ||
          typeof replacesRaw !== "string" ||
          replacesRaw === "" ||
          replacesRaw === e.clientId ||
          !/^https?:/i.test(destUrl)
        ) {
          gateLog("precondition");
          return null;
        }
        let shellWin = null as WindowClient | null | undefined;
        let lookupFailed = false;
        try {
          shellWin = (await raceBoot(
            self.clients.get(replacesRaw),
            "shell client lookup",
            PRE_DEADLINE_BOUND_MS,
          )) as WindowClient | null | undefined;
        } catch {
          /* lookup unavailable: the navigation serves as today */
          lookupFailed = true;
          shellWin = null;
        }
        if (
          !shellWin ||
          shellWin.type !== "window" ||
          shellWin.frameType !== "top-level"
        ) {
          gateLog(
            lookupFailed
              ? "lookup-error"
              : !shellWin
                ? "replaced-unresolved"
                : shellWin.type !== "window"
                  ? "replaced-type-" + String(shellWin.type)
                  : "replaced-frame-" + String(shellWin.frameType),
          );
          return null;
        }
        try {
          const su = new URL(shellWin.url, self.location.origin);
          if (su.origin !== self.location.origin) {
            gateLog("shell-origin-" + su.origin);
            return null;
          }
          if (su.pathname !== "/" && su.pathname !== "/index.html") {
            gateLog("shell-path-" + su.pathname);
            return null;
          }
        } catch {
          gateLog("shell-url-unparsable");
          return null;
        }
        gateLog("fired");
        const etid = DIAG.trace(replacesRaw);
        netLogPush({
          method: e.request.method,
          traceId: etid,
          path: url.pathname + url.search,
          dest: destUrl,
          status: 0,
          rtype: classifyRtype(reqDest(e.request), ""),
          ms: -1,
          bytes: -1,
          verdict: "escape: shell navigation recaptured as a tab",
          transport: "engine",
          detail: { internalUrl: url.href, ttfb: -1 },
        });
        DIAG.emit({
          traceId: etid,
          requestId: etid,
          category: "SERVICE_WORKER",
          severity: "info",
          stage: "REQUEST_INTERCEPTED",
          message: "top-level shell hijack recaptured as a new tab",
          url: destUrl,
        });
        shellWin.postMessage({ lb: "zlescape", data: { dest: destUrl } });
        return Response.error();
      };
      if (foreign) {
        /* #416 slice 1: a cross-origin target hijacking the shell is
           recaptured here, ahead of the foreign policy (the browser
           allows the navigation because engine panes are same-origin
           windows; the shell must not move off-origin either). */
        const foreignEsc = await shellHijack(url.href);
        if (foreignEsc) return foreignEsc;
        /* Issue #34. The client lookup is the only async part; the
           policy itself is pure and unit-tested. */
        let clientUrl: string | undefined;
        try {
          if (e.clientId) {
            const client = await raceBoot(self.clients.get(e.clientId), "foreign client lookup", PRE_DEADLINE_BOUND_MS);
            if (client) clientUrl = client.url;
          }
        } catch {
          /* lookup unavailable: the classifier fails closed */
        }
        const policy = classifyForeign({
          requestUrl: e.request.url,
          engineOrigin: self.location.origin,
          method: e.request.method,
          preflight: e.request.headers.has("access-control-request-method"),
          clientUrl,
          hasContext: !!contextOf(VCTX, e.clientId),
        });
        if (policy === "passthrough") {
          /* #30 escape telemetry, now scoped to host-app traffic (and
             honest residuals like blob workers): the browser handles
             it directly. status 0 with ms/bytes -1: the engine never
             sees the response and claims no timing for it. */
          let initiator: string | undefined;
          try {
            if (e.request.referrer) initiator = decodeClientUrl(new URL(e.request.referrer, self.location.origin)) ?? undefined;
          } catch {
            /* initiator stays unknown */
          }
          netLogPush({
            method: e.request.method,
            traceId: DIAG.trace(e.resultingClientId || e.clientId),
            path: url.pathname + url.search,
            dest: e.request.url,
            status: 0,
            rtype: classifyRtype(reqDest(e.request), ""),
            ms: -1,
            bytes: -1,
            verdict: "passthrough: cross-origin",
            transport: "browser",
            detail: { internalUrl: e.request.url, ttfb: -1, initiator },
          });
          return passthroughFetch(e.request);
        }
        if (policy === "preflight") {
          /* The engine answers the preflight locally; the actual
             request routes through the pipeline below it. */
          const h = preflightHeaders({
            requestMethod: e.request.headers.get("access-control-request-method"),
            requestHeaders: e.request.headers.get("access-control-request-headers"),
            credentials: e.request.credentials,
            engineOrigin: self.location.origin,
          });
          let pfInitiator: string | undefined;
          try {
            if (clientUrl) pfInitiator = decodePath(new URL(clientUrl, self.location.origin).pathname) || undefined;
          } catch {
            /* initiator stays unknown */
          }
          netLogPush({
            method: "OPTIONS",
            traceId: DIAG.trace(e.resultingClientId || e.clientId),
            path: url.href,
            dest: url.href,
            status: 204,
            rtype: classifyRtype(reqDest(e.request), ""),
            ms: 0,
            bytes: 0,
            verdict: "cors-preflight: answered by engine",
            transport: "engine",
            detail: { internalUrl: url.href, ttfb: 0, initiator: pfInitiator },
          });
          return new Response(null, { status: 204, headers: h });
        }
        /* #751: a foreign-origin request whose path is a runtime
           origin-join of the engine's own absolute route literal
           (page JS read a rewritten URL literal - Discord's
           window.GLOBAL_ENV.API_ENDPOINT - and glued it onto its
           virtual origin with a slash) recovers to the route's real
           destination here, ahead of the plaintext-foreign fallback:
           the verbatim garbage URL is the guaranteed-upstream-404
           class this recovery exists to stop. MAC-verified through
           recoverJoinedPath; a null decode keeps the plain foreign
           destination below. The query rides on the outer URL (the
           join head never carries it), so the recovered destination
           takes url.search. */
        const joinedForeign = recoverJoinedPath(url.pathname);
        if (joinedForeign !== null) {
          const jtid = DIAG.trace(e.resultingClientId || e.clientId);
          DIAG.emit({
            traceId: jtid,
            requestId: jtid,
            category: "REWRITE",
            severity: "info",
            stage: "REQUEST_INTERCEPTED",
            message: "origin-joined engine route recovered at the foreign seam (#751)",
            url: joinedForeign,
          });
          dest0 = unwrapDest(mergeRouteSearch(joinedForeign, url.search));
        } else {
          dest0 = url.href;
          /* #609: under strict opacity this plaintext-destination
             shape is a fallback class the page could not mint
             opaquely (a refused mint, an unreachable worker, the
             navguard encode, the worker prelude): functional by
             design, recorded as a downgrade. */
          if (strictOpacityEnabled()) opacityDowngrade(e, "plaintext cross-origin request", url.href);
        }
      } else if (qHandle !== null && url.pathname !== "/widget/app/so") {
        /* #703 wild: the apps-widget loader surface owns its pathname
           ahead of the committed-query class. The injector (phase 2)
           grafts the page's zlNavh onto the widget URL page JS builds,
           so a live token on /widget/app/so is the widget fetch
           class, not a committed route; the widget branch below
           rebase-arms on the token with a MAC-gated, fail-closed
           origin repair and the engine token never reaches upstream.
           Committed subframe srcs ride engine prefix routes by
           construction (#611), so no committed route loses its
           decode. */
        /* Injector phase 2: the query-shape committed route. The live
           token names the origin; the real path and query are the
           committed URL itself. The destination carries its own real
           query (the token rode the search string), so
           routeCarriesQuery stays false: no merge, no doubled query. */
        dest0 = qHandle.destination;
        /* #725/#708: a bare clean-path commit (the stored-handle
           sentinel class, live pin 247: /_/bscframe served through the
           navset 302 chain) never decodes as a client URL, so the
           virtual-origin reply's senderOrigin fails closed for it -
           and this seam resolved the true destination worker-side.
           Record it, the same trust the fallback branch's #725
           recording carries; decodable commits are skipped (their
           senderOrigin already answers). */
        if (decodeClientUrl(url) === null) {
          recordRealmOrigin(e.resultingClientId || e.clientId || "", dest0);
        }
      } else if (url.pathname.includes(NAVP)) {
        /* #101: a root-relative or relative input re-emitted by the
           page or a guarded child realm as <parent route>/<NAVP>/
           <encoded input>; the parent decodes to its destination and
           the tail resolves against it. #157: this branch runs BEFORE
           the NAV and NAVH branches (a NAVH parent carries the marker
           inside its plaintext suffix, where the handle branch would
           resolve it into the upstream path), and the parent decode
           covers scheme routes, NAVH handles and NAV navigation
           routes. A bad route is never guessed. */
        /* #508-class: a parked parent decodes to nothing; the parked
           URL's own zlNavh names the page's virtual home. */
        /* Stored-handle transport: the handle may live in the nav store. */
        /* #792: a prel tail on a NESTED-frame navigation is emitted by
           the ASSIGNING document (a frame.src write resolves against the
           parent's base), so anchors derived from the TARGET frame's own
           context or folded base must not win; the prel parent path and
           its nav-store record name the emitter's route. */
        const nestedNav =
          e.request.mode === "navigate" && reqDest(e.request) !== "document";
        const navpTok = queryHandleToken(url.search) ?? stTok;
        let navpBase = navpTok ? decodeNavHandle(navpTok) : null;
        /* #492-class parked parent: the prel request itself carries no
           handle; the parked document URL (the referrer) carries zlNavh,
           and the client's own established context names its virtual
           home. MAC-verified handle decode or the frame's own context,
           never a guess. */
        if (!navpBase) {
          let refTok: string | null = null;
          try {
            const ref = e.request.referrer;
            refTok = ref ? queryHandleToken(new URL(ref).search) ?? stTok : null;
          } catch {
            refTok = null;
          }
          navpBase = refTok ? decodeNavHandle(refTok) : null;
          if (!navpBase && !nestedNav) {
            const ctx = contextOf(VCTX, e.clientId);
            /* the committed context URL carries the full path; the bare origin
               would root-anchor a relative prel body into an upstream 404 */
            navpBase =
              ctx && /^https?:/i.test(ctx.currentUrl)
                ? ctx.currentUrl
                : ctx && /^https?:/i.test(ctx.targetOrigin)
                  ? ctx.targetOrigin
                  : null;
          }
        }
        /* #708 sentinel class: the prel parent can be a CLEAN
           stored-handle commit (queryRoutes committed the pane's real
           path with the token only in the nav store, never in the
           search; live run-19-32: /v3/signin/identifier/__zl_prel__/
           %2F_%2Fbscframe died here and the /_/bscframe sentinel was
           never served, so the BotGuard realm never armed). The
           referrer's own path+search (same-origin only) and the bare
           parent path are the record keys; the token is MAC-verified
           by decodeNavHandle, and an ambiguous global entry reads
           null - the same store and trust the clean-path document
           lookups already grant. No record, or a tampered token:
           null, the 404 stands. */
        if (!navpBase) {
          const pcut = url.pathname.indexOf(NAVP);
          if (pcut > 0) {
            const parentPath = url.pathname.slice(0, pcut);
            const pu: URL[] = [];
            try {
              const ref = new URL(e.request.referrer);
              if (ref.origin === self.location.origin && ref.pathname === parentPath) pu.push(ref);
            } catch {
              /* no usable referrer: the pathname-only candidate stands */
            }
            try {
              pu.push(new URL(parentPath, self.location.origin));
            } catch {
              /* the parent path is not a URL: no store lookup */
            }
            for (const cand of pu) {
              try {
                const rec = await navGet(e.clientId || e.resultingClientId || "", cand);
                /* Speedometer-class: the token names the origin only; the record's
                   own committed URL carries the real directory - decode the
                   full destination (MAC-verified, fail-closed) so a relative
                   prel body joins there, never at the origin root (404). */
                const dest = rec
                  ? (decodeCommittedHandle(cand, rec.token)?.destination ??
                    decodeNavHandle(rec.token) ??
                    decodeCommittedHandle(cand, rec.token, { expired: true })?.destination ??
                    decodeNavHandle(rec.token, { expired: true }))
                  : null;
                if (dest && /^https?:/i.test(dest)) {
                  navpBase = dest;
                  break;
                }
              } catch {
                /* next candidate; a store failure keeps the 404 */
              }
            }
            /* #708: the live 21-39 strand missed both exact keys - the
               guard's parent is the bare pathname (no search) and
               sentinel frames send no referrer - so the pathname scope
               is the last chance. Token still MAC-verified. */
            if (!navpBase) {
              try {
                const prec = await navGetPath(new URL(parentPath, self.location.origin));
                const pdest = prec
                  ? (decodeCommittedHandle(new URL(parentPath, self.location.origin), prec.token)?.destination ??
                    decodeNavHandle(prec.token) ??
                    decodeCommittedHandle(new URL(parentPath, self.location.origin), prec.token, { expired: true })?.destination ??
                    decodeNavHandle(prec.token, { expired: true }))
                  : null;
                if (pdest && /^https?:/i.test(pdest)) navpBase = pdest;
              } catch {
                /* no pathname record: the 404 stands */
              }
            }
          }
        }
        /* #792 last resort: a nested-frame navigation whose emitter left
           no decodable parent record still gets the target frame's own
           context as the anchor - correct whenever the frame navigates
           itself, and better than a bare 404 otherwise. */
        if (!navpBase && nestedNav) {
          const ctx7 = contextOf(VCTX, e.clientId);
          navpBase =
            ctx7 && /^https?:/i.test(ctx7.currentUrl)
              ? ctx7.currentUrl
              : ctx7 && /^https?:/i.test(ctx7.targetOrigin)
                ? ctx7.targetOrigin
                : null;
        }
        /* #707: HTML effective-base semantics for RELATIVE prel tails.
           The transform registered the document's folded <base>
           (hostless) for this client while the document streamed, and
           a browser resolves a relative input against the base
           element, not the document URL. The home is the parked
           decode when one decoded, the client context origin
           otherwise; the join is path-only (hostless plus an
           absolute home stays home-origin by construction), and the
           parent-route destination remains the fallback when no
           fold is on record. */
        let effBase7: string | null = null;
        /* #792: a prel tail on a NESTED-frame navigation is
           emitted by the ASSIGNING document (a frame.src write resolves
           against the parent's base), and the prel URL's parent path
           already carries that emitter's route, so the target frame's
           own recorded base must not re-anchor the tail: it nested the
           tail under the frame's previous directory and browserbench
           suite iframes 404'd with a doubled path (MotionMark
           tests/core/tests/core, Speedometer lit-complex/dist/resources).
           Same-document prels (top-level navigations, fetches) keep the
           folded-base win (#707). */
        const vbCid7 = nestedNav ? "" : e.resultingClientId || e.clientId || "";
        const vb7 = vbCid7 ? vbaseOfClient.get(vbCid7) : undefined;
        if (vb7) {
          const vbCtx7 = contextOf(VCTX, e.clientId);
          const vbHome7 =
            navpBase && /^https?:\/\//i.test(navpBase)
              ? navpBase
              : vbCtx7 && /^https?:/i.test(vbCtx7.targetOrigin)
                ? vbCtx7.targetOrigin
                : null;
          if (vbHome7) {
            try {
              effBase7 = new URL(vb7, vbHome7).href;
            } catch {
              effBase7 = null;
            }
          }
        }
        const navpDest = navpResolve(url.pathname, undefined, navpBase, effBase7, url.search);
        if (!navpDest) return navOutcome(e, url, 404, "route", "zeolite: bad route");
        /* URL fidelity (the Google sei reload class): a GET
           navigation on a NAVH-parent prel tail resolves correctly,
           but the reloaded document would park on the opaque prel
           pathname with its query folded inside it, invisible to
           location.search, so session-refresh flows that reload once
           in a real browser re-trigger here and the SPA state breaks.
           Serve the same destination on the visible handle form: one
           same-origin 302, then the document owns a URL whose path
           and query it can read. Fetches and non-GET navigations keep
           the prel decode (a redirect would strip a POST body).
           #383: non-NAVH parents get a fresh minted handle too -
           the prel decode already resolved the full destination,
           so the clean form needs nothing from the parent. */
        if (e.request.method === "GET" && e.request.mode === "navigate") {
          /* Stored-handle transport: redirect through the navset mint route;
             the SW lands the clean tail and records the handle. */
          const navc = queryRoutesEnabled()
            ? navCommitLocation(navpDest, navpTok ? decodeNavHandleRoot(navpTok) ?? undefined : undefined)
            : null;
          const clean = navc ?? navhCleanFromPrel(url.pathname, navpDest);
          if (clean) {
            const traceId = DIAG.trace(e.resultingClientId || e.clientId);
            netLogPush({
              method: e.request.method,
              traceId,
              path: url.pathname + url.search,
              dest: navpDest,
              status: 302,
              rtype: classifyRtype(reqDest(e.request), ""),
              ms: 0,
              bytes: 0,
              verdict: "engine: prel navigation redirected to the visible handle form",
              transport: "engine",
              detail: { internalUrl: clean, ttfb: 0 },
            });
            return new Response(null, { status: 302, headers: { location: clean } });
          }
        }
        dest0 = navpDest;
      } else if (url.pathname.startsWith(NAV + "/")) {
        /* Issue #28: the bootstrap nav guard rewrites absolute
           cross-origin URLs (window.open, anchor/area/iframe/form/link
           property and setAttribute assignments) to this marker route,
           so the load or navigation reaches the engine instead of the
           browser going direct (cross-origin navigations never reach
           the fetch handler otherwise: SW interception is scope-bound).
           Issue #32: the target travels base64url-encoded in the path
           (same opacity level as every other engine route), so no
           plaintext destination appears in a DOM value, the address
           bar or history; only http(s) targets are accepted, anything
           else is a bad route.
           #62: the branch matched the bare marker path only
           (url.pathname === NAV), which never occurs - navEncode
           always appends "/" + tail - so every marker navigation fell
           into the escaped-path recovery and resolved the marker
           segment against the page's virtual origin. Fixed to match
           the emitted shape. */
        const navBytes = b64uDecode(url.pathname.slice(NAV.length + 1).split(/[?#]/)[0]);
        const nav = navBytes ? new TextDecoder().decode(navBytes) : null;
        /* #31: a bad marker target is a navigation strand - the error
           page replaces the bare 404 text for navigations. */
        if (!nav || !/^https?:\/\//.test(nav)) return navOutcome(e, url, 404, "route", "zeolite: bad route");
        /* #612/#634 (the #290 prel contract for marker routes): a GET
           top-level navigation on a marker route decodes correctly, but
           the document would park on the opaque marker pathname, and
           page JS that reads its own location then decorates the marker
           itself (the /__zl_nav__/?sso_reload=true upstream-400 class)
           or hands the raw marker to other surfaces. Serve the decoded
           destination on the visible handle form instead: one
           same-origin 302, then the document owns a URL whose path and
           query it can read. Pane navigations keep the in-place serve
           (their surface stamp fails closed as iframe, #612); fetches
           and non-GET keep it too (a redirect strips a POST body). */
        /* #633: the marker URL's own search is page decoration and
           unions onto the payload (mergeRouteSearch, outer params
           winning) - the contract markerPathDest and decodeClientUrl
           already apply. Without the union the decoration was silently
           dropped from both the upstream target and the minted handle
           form below, the dropped-query-params class on the sign-in
           flows. */
        const navFull = url.search ? mergeRouteSearch(nav, url.search) : nav;
        if (e.request.method === "GET" && e.request.mode === "navigate" && e.request.destination === "document") {
          /* Stored-handle transport: redirect through the navset mint route. */
          const navLoc =
            (queryRoutesEnabled() ? navCommitLocation(navFull) : null) ??
            buildNavHandleUrl(navFull, NAVH_TTL_MS);
          if (navLoc) {
            const ntid = DIAG.trace(e.resultingClientId || e.clientId);
            netLogPush({
              method: e.request.method,
              traceId: ntid,
              path: url.pathname + url.search,
              dest: navFull,
              status: 302,
              rtype: classifyRtype(reqDest(e.request), ""),
              ms: 0,
              bytes: 0,
              verdict: "engine: marker navigation redirected to the visible handle form",
              transport: "engine",
              detail: { internalUrl: navLoc, ttfb: 0 },
            });
            return new Response(null, { status: 302, headers: { location: navLoc } });
          }
        }
        dest0 = nav;
        /* #633: the real query rides in the marker route's search, like
           every sibling branch (NAVH #144, /j/ routes) - the merge seam
           below unions it onto the payload instead of dropping it. */
        routeCarriesQuery = true;
      } else if (url.pathname.startsWith(NAVH + "/")) {
        /* #63 (#54 design D): the opaque initial-navigation handle.
           The host asked for it over the host-gated zl:navHandle
           message; the tail is a keyed token (decodeNavHandle walks
           the route-key history, so a handle minted before a SW
           restart or a key rotation still navigates). An expired,
           tampered or wrong-key tail fails closed to the same
           navigation strand a bad route gets - never a guess. */
        const navhTail = url.pathname.slice(NAVH.length + 1).split(/[?#]/)[0];
        /* #63 unchanged contract first: a bare, unexpired handle is
           the navigation itself (and a bare subresource fetch of the
           handle route keeps serving the handle destination). A tail
           with a "/" cannot be a token: the URL parser drops the
           token segment whenever it resolves a relative input, so
           <token>/<suffix> is always a page-built path. */
        const handleDest = navhTail.includes("/") ? null : decodeNavHandle(navhTail);
        if (handleDest) {
          dest0 = handleDest;
          /* #144: the real query rides in the route search; the merge
             seam unions it with a full-dest token's own query (outer
             winning per key), so a legacy token that carries one
             keeps its params even when the route has a search. */
          routeCarriesQuery = true;
        } else if (e.request.mode === "navigate") {
          /* #144: pathname-routed SPAs parked on the opaque handle
             route push location.pathname-built URLs as
             <handle>/<suffix> navigations. Recover them with the
             same tail semantics the fetch strand uses (#143): the
             suffix appends to the token destination own page
             path, the requesting client context as the base when
             one exists. A bare expired or rotated handle keeps
             the honest 404 strand, and a suffix that recovers to
             nothing strands too - never a guess. */
          const navhNavSlash = navhTail.indexOf("/");
          const navhNavCtx = navhNavSlash >= 0 ? contextOf(VCTX, e.clientId) : null;
          const navhNavRec =
            navhNavSlash >= 0
              ? navhTailDest(
                  navhTail,
                  navhNavCtx ? navhNavCtx.currentUrl : null,
                  looksKeyedToken(currentPrefix() + navhTail.slice(0, navhNavSlash)),
                  decodeNavHandle,
                )
              : null;
          if (!navhNavRec) {
            /* #385: an expired token whose MAC still verifies is one
               this engine minted, so a reload or back/forward to it
               must not strand the page. GET navigations answer ONE
               same-origin 302 to a fresh handle for the same
               destination (same visible path suffix, same route
               query), so the document owns a route that decodes
               again. A tampered or wrong-key token decodes to
               nothing and keeps the honest 404 - the re-mint never
               widens reach. POST keeps the 404 (a redirect strips
               the body); fetches keep the expiry (their branch is
               untouched). */
            if (e.request.method === "GET") {
              const navhExpHead = navhNavSlash >= 0 ? navhTail.slice(0, navhNavSlash) : navhTail;
              const navhExpired = decodeExpiredNavHandle(navhExpHead);
              if (navhExpired) {
                const navhFresh = buildNavHandleUrl(
                  navhExpired.destination,
                  NAVH_TTL_MS,
                  navhExpired.rootClientId,
                );
                if (navhFresh) {
                  const navhSuffix = navhNavSlash >= 0 ? navhTail.slice(navhNavSlash) : "";
                  const clean = navhFresh + navhSuffix + url.search;
                  const traceId = DIAG.trace(e.resultingClientId || e.clientId);
                  netLogPush({
                    method: e.request.method,
                    traceId,
                    path: url.pathname + url.search,
                    dest: navhExpired.destination,
                    status: 302,
                    rtype: classifyRtype(reqDest(e.request), ""),
                    ms: 0,
                    bytes: 0,
                    verdict: "engine: expired navigation handle re-minted",
                    transport: "engine",
                    detail: { internalUrl: clean, ttfb: 0 },
                  });
                  return new Response(null, { status: 302, headers: { location: clean } });
                }
              }
            }
            return navOutcome(e, url, 404, "route", "zeolite: bad or expired navigation handle");
          }
          dest0 = navhNavRec;
          /* #144: the tail resolution is query-free by construction
             (navhTail strips the search); the real query rides in the
             route search. */
          routeCarriesQuery = true;
        } else {
          /* #143 follow-up: a page parked on the opaque handle route
             cannot read its real path (LegacyUnforgeable location),
             so runtime URL building that appends to
             location.pathname arrives as <handle>/<suffix>, and a
             relative fetch the URL parser resolves against the
             opaque location arrives as a bare tail. Both recover
             against the requesting client virtual context (#33),
             the handle token as the context-less fallback;
             token-shaped tails that do not decode keep the honest
             404 (a rotation strand, never a guess). Navigations
             recover in their own branch above (#144); this fetch
             branch strands only what recovers to nothing. */
          const navhCtx = contextOf(VCTX, e.clientId);
          /* Token shape is a property of the head segment: a
             suffix-bearing tail is never one token, and a bare tail
             is judged whole. */
          const navhSlash = navhTail.indexOf("/");
          const navhHead = navhSlash >= 0 ? navhTail.slice(0, navhSlash) : navhTail;
          const navhRec = navhTailDest(
            navhTail,
            navhCtx ? navhCtx.currentUrl : null,
            looksKeyedToken(currentPrefix() + navhHead),
            decodeNavHandle,
          );
          if (!navhRec) return navOutcome(e, url, 404, "route", "zeolite: bad or expired navigation handle");
          dest0 = navhRec;
          routeCarriesQuery = true; /* #144: the real query rides in the route search */
        }
      } else if (isEnginePath(url.pathname)) {
        let raw = decodePath(url.pathname);
        /* #609: under strict opacity a legacy-tail decode is a
           downgrade row: the route reached the browser decodable.
           Keyed tails are exempt (decodePath's keyed arm), and the
           check runs before recoverPath/relative recovery so a
           hit means a genuine legacy route. */
        if (raw && strictOpacityEnabled() && !looksKeyedToken(url.pathname))
          opacityDowngrade(e, "legacy route", raw);
        let carriesQuery = true;
        /* Concatenated-route recovery: the JS literal pass mints a
           keyed route for a string literal that is only a URL
           fragment, and runtime string concatenation appends the rest
           after the token (<token><plaintext>). decodePath rejects
           the whole tail; recoverPath retries every prefix as a
           MAC-verified token and appends the remainder verbatim -
           global by token shape, never by site. */
        if (!raw) raw = recoverPath(url.pathname);
        /* Relative-path recovery, subresources only: a relative URL
           the rewriter misses resolves against the doc route into
           /zl/<plaintext-tail>. Resolve it against the requesting
           client's virtual context, then the referrer - the same
           chain the escaped-path branch below uses. The tail stays
           directory-relative (no forced leading "/"): a document at
           /a/b/page.html referencing img/x.png means /a/b/img/x.png,
           not /img/x.png. Navigations and token-shaped tails keep the
           honest error: a rotated key or a garbage link is a
           user-visible strand, not something to guess about. relTail
           already carries url.search, so the query must not be
           appended a second time. */
        if (
          !raw &&
          e.request.mode !== "navigate" &&
          !looksKeyedToken(url.pathname)
        ) {
          /* Bare prefix keeps the old root-relative meaning: "" would
             resolve to the page's own URL, not the site root. */
          const stripped = url.pathname.slice(currentPrefix().length);
          const relTail = (stripped === "" ? "/" : stripped) + url.search;
          raw = resolveRelative(VCTX, e.clientId, relTail);
          /* #831: this subresource may have raced the client's document
             serve (VCTX is written there); await the pending context,
             bounded, before the referrer compat fallback runs. */
          if (!raw) {
            await awaitVctxPending(e.clientId, VCTX_PENDING_BUDGET_MS);
            raw = resolveRelative(VCTX, e.clientId, relTail);
          }
          /* #535: a restarted worker has never seen this client id;
             rehydrate the context from the browser-committed client
             URL before the referrer compat fallback runs. */
          if (!raw && (await rehydrateClientContext(e.clientId)))
            raw = resolveRelative(VCTX, e.clientId, relTail);
          if (!raw && e.request.referrer)
            raw = referrerDest(e.request.referrer, relTail);
          if (raw) carriesQuery = false;
        }
        /* #31: an undecodable engine route answers the error page for
           navigations (bad route), the short text for subresources.
           A token-shaped tail is almost certainly a route minted
           under a key this worker no longer holds - a key rotation
           strands every old route - so it gets its own reason instead
           of the generic bad-route text. */
        if (!raw) {
          /* #100: a token-shaped tail no held key decodes is a
             stranded route (a rotation) or a corrupt/mis-minted token;
             the path alone cannot tell them apart, so the diag event
             names the honest cause: unknown. Tail length recorded -
             a truncation or a mis-appended literal shows up there. */
          if (looksKeyedToken(url.pathname)) {
            /* #290: the failed route alone cannot name the page that
               minted it, so a live miss (the /sorry bot-wall script
               class) was unattributable from one capture. Record the
               requesting page's virtual URL when the worker knows the
               client, alongside the opaque route; nothing is guessed. */
            const pageCtx = contextOf(VCTX, e.clientId);
            DIAG.emit({
              category: "REWRITE",
              severity: "warning",
              cause: "unknown",
              message: "keyed route decode failed (route key rotated?)",
              technicalReason:
                "tail " +
                url.pathname.slice(currentPrefix().length).split(/[?#]/)[0].length +
                " chars" +
                (pageCtx ? "; requesting page " + pageCtx.currentUrl : ""),
              url: url.href,
            });
          }
          return navOutcome(
            e,
            url,
            404,
            "route",
            looksKeyedToken(url.pathname)
              ? "zeolite: undecodable keyed route (route key rotated?)"
              : "zeolite: bad route",
          );
        }
        dest0 = unwrapDest(raw);
        routeCarriesQuery = carriesQuery;
      } else if (
        /* #703: the apps-widget fetch class. Page JS builds the widget
           loader URL from window.location.origin (LegacyUnforgeable,
           the #112 co= class), so the fetch lands here as a bare
           engine-origin /widget/app/so path: no route mint, nothing
           to decode, and the #420 origin= virtualizer never sees
           it because the URL never becomes an ogs.google.com
           request. Rebase the known widget surface to its real
           host ahead of the context recovery, sinking into the
           same pipeline as the sub-frame form (virtualOgsOrigin
           below then repairs the origin= parameter from the
           referrer page origin). ponytail: one observed
           fetch-built path; a new widget surface gets its own
           entry. Fail closed: no proxied client context and no
           decodable route referrer keeps the #101 passthrough.
           #703 wild follow-up: the injector (phase 2) appends the
           page's zlNavh query handle to the engine-origin URL page
           JS builds, so the request can carry the MAC-verified page
           origin on itself even with no client context and an
           origin-form referrer (strict referrer policy strips the
           route). That handle is an honest third arm: no token keeps
           the passthrough, and the origin virtualizer below re-derives
           and verifies the token before any rewrite. */
        url.pathname === "/widget/app/so" &&
        (contextOf(VCTX, e.clientId) ||
          referrerOrigin(e.request.referrer) !== null ||
          queryHandleToken(url.search) !== null)
      ) {
        dest0 = "https://ogs.google.com/widget/app/so" + url.search;
        const wtrace = DIAG.trace(e.resultingClientId || e.clientId);
        DIAG.emit({
          traceId: wtrace,
          requestId: wtrace,
          category: "REWRITE",
          severity: "info",
          stage: "REQUEST_INTERCEPTED",
          message: "apps widget fetch rebased to ogs.google.com (#703)",
          url: dest0,
        });
      } else {
        if (isEngineAsset(url.pathname)) return fetch(e.request); // engine asset: passthrough
        /* #63: with the navHandles opt-in on, the plaintext ?url=
           embed is refused at the fetch handler - the destination must
           arrive via a zl:navHandle route instead, so no plaintext
           target is ever browser-visible on the deployment. Scope-root
           only (the embed page's own URL): the bare landing page with
           no ?url= keeps serving so an operator can read the hint. */
        if (
          navHandlesEnabled() &&
          e.request.mode === "navigate" &&
          url.pathname === new URL(self.registration.scope).pathname &&
          url.searchParams.get("url")
        ) {
          return navOutcome(e, url, 403, "blocked", "zeolite: plaintext ?url= embed refused (navHandles opt-in; use zl:navHandle)");
        }
        /* #609: with navHandles off, a strict deployment still
           serves the plaintext ?url= embed (the fallback that
           cannot hard-fail) - record the downgrade. */
        if (
          strictOpacityEnabled() &&
          e.request.mode === "navigate" &&
          url.pathname === new URL(self.registration.scope).pathname &&
          url.searchParams.get("url")
        )
          opacityDowngrade(e, "plaintext ?url= embed", url.href);
        /* Wave 46 follow-up (the split-origin URL-bar strand): a legacy
           /zl/<b64u> route that reaches this seam is a route, never a
           page-relative tail. The split-origin content worker keeps its
           own configured prefix (LB pushes /zl/ only to the app worker),
           so every frame navigation to a legacy route lands here; the #33
           context recovery below used to resolve the route path against
           the PREVIOUS page's virtual origin (https://prev.example/zl/
           <b64u>), a guaranteed 404 strand for every URL-bar navigation
           once the previous page had settled. decodeLegacyRoute already
           validates the whole shape (two segments, the configured prefix
           or the reserved "zl" segment, a strict-UTF-8 http(s) b64u
           payload, never a keyed tail), so a decode wins here; an
           undecodable tail keeps the ordinary #33/#113/#389 order below,
           and a genuine escaped relative path (single or deeper
           segments, or a tail that does not decode to an http(s)
           destination) is untouched. */
        const legacyFirst = decodeLegacyRoute(url.pathname);
        /* #751: a same-origin path that is a runtime origin-join of
           the engine's own absolute route literal (the Discord
           API_ENDPOINT class: page JS read the rewriter's absolute
           split-route URL and glued it onto location.origin with a
           slash) recovers ahead of the #33 context resolution -
           resolving the join against the page's virtual origin
           composes exactly the garbage destination that 404s
           upstream. MAC-verified through recoverJoinedPath; a null
           decode keeps the ordinary order below. The query rides on
           the outer URL, so the recovered destination takes
           url.search. */
        const joinedFirst = legacyFirst ? null : recoverJoinedPath(url.pathname);
        let ctxDest = legacyFirst || joinedFirst !== null
          ? null
          : resolveRelative(VCTX, e.clientId, url.pathname + url.search);
        /* #831: the document serve may still be in flight (this request
           raced it); await the pending context, bounded, before the
           restart rehydrate and referrer fallback run. */
        if (!legacyFirst && joinedFirst === null && !ctxDest) {
          await awaitVctxPending(e.clientId, VCTX_PENDING_BUDGET_MS);
          ctxDest = resolveRelative(VCTX, e.clientId, url.pathname + url.search);
        }
        /* #535: a worker restart wiped this client's context; the
           browser-committed client URL re-establishes it before the
           bare path is declared unresolvable. */
        if (!legacyFirst && joinedFirst === null && !ctxDest) {
          const rehydrated = await rehydrateClientContext(e.clientId);
          if (rehydrated)
            ctxDest = resolveRelative(VCTX, e.clientId, url.pathname + url.search);
        }
        if (legacyFirst) {
          const ltid = DIAG.trace(e.resultingClientId || e.clientId);
          DIAG.emit({
            traceId: ltid,
            requestId: ltid,
            category: "REWRITE",
            severity: "info",
            stage: "REQUEST_INTERCEPTED",
            message: "legacy route decoded ahead of the context recovery (split-origin prefix gap)",
            url: legacyFirst,
          });
          dest0 = unwrapDest(legacyFirst);
          routeCarriesQuery = true;
          if (strictOpacityEnabled()) opacityDowngrade(e, "legacy route", legacyFirst);
        } else if (joinedFirst !== null) {
          const jtid = DIAG.trace(e.resultingClientId || e.clientId);
          DIAG.emit({
            traceId: jtid,
            requestId: jtid,
            category: "REWRITE",
            severity: "info",
            stage: "REQUEST_INTERCEPTED",
            message: "origin-joined engine route recovered ahead of the context resolution (#751)",
            url: joinedFirst,
          });
          dest0 = unwrapDest(mergeRouteSearch(joinedFirst, url.search));
        } else if (ctxDest) {
          /* #511 (the cyber.blooket join class): a same-virtual-origin
             navigation the page performed through a NATIVE location
             write (window.location.href in bundled JS, an un-renamed
             realm; the #235 rename cannot reach these) lands on the
             bare same-origin path, and the #33 context recovery above
             resolves it. Serving the document at the bare path leaves
             no handle in the URL, so every page-side history write
             re-anchors through the vloc entry+NAVP mint (its
             navq-less arm) and parks the document on the opaque prel
             pathname; a pathname-routed SPA reading the native
             location then misses every route and renders its
             catch-all (Blooket's literal "Game not found."). Answer
             the navigation the way the initial navigation was
             answered: one same-origin 302 to the visible query-shape
             handle form (real path + fresh zlNavh token), so the
             document owns a URL whose pathname it can read and whose
             history writes commit the real path natively. Fail-closed:
             no mint (no route key, or the path collides with an
             engine surface), an existing handle param (the qHandle
             branch owns those), or a non-GET navigation keeps the
             direct serve (a redirect would strip a POST body). */
          if (
            e.request.method === "GET" &&
            e.request.mode === "navigate" &&
            !queryHandleToken(url.search)
          ) {
            /* Stored-handle transport: redirect through the navset mint route. */
            const ctxLoc = queryRoutesEnabled() ? navCommitLocation(ctxDest) : null;
            if (ctxLoc) {
              const traceId = DIAG.trace(e.resultingClientId || e.clientId);
              netLogPush({
                method: e.request.method,
                traceId,
                path: url.pathname + url.search,
                dest: ctxDest,
                status: 302,
                rtype: classifyRtype(reqDest(e.request), ""),
                ms: 0,
                bytes: 0,
                verdict: "engine: context navigation redirected to the visible handle form",
                transport: "engine",
                detail: { internalUrl: ctxLoc, ttfb: 0 },
              });
              return new Response(null, { status: 302, headers: { location: ctxLoc } });
            }
          }
          dest0 = ctxDest;
        } else {
          const refDest = e.request.referrer
            ? referrerDest(e.request.referrer, url.pathname + url.search)
            : null;
          if (!refDest) {
            /* #113: a legacy route minted under a prefix this worker
               has not configured yet (a cold start, the boot config
               race) reaches this seam because decodePath knows only
               the configured prefix, and passing it through is a
               proxy-origin 404. Recover the tail here. */
            const legacy = decodeLegacyRoute(url.pathname);
            if (legacy) {
              const ltid = DIAG.trace(e.resultingClientId || e.clientId);
              DIAG.emit({
                traceId: ltid,
                requestId: ltid,
                category: "REWRITE",
                severity: "info",
                stage: "REQUEST_INTERCEPTED",
                message: "legacy route recovered at the escape seam (route shape not configured yet)",
                url: legacy,
              });
              dest0 = unwrapDest(legacy);
              routeCarriesQuery = true;
              if (strictOpacityEnabled()) opacityDowngrade(e, "legacy route", legacy);
            } else if (legacyRouteShaped(url.pathname)) {
              /* #389: the path carries the engine's own mintable
                 route shape but nothing decodes it (a corrupt or
                 truncated tail - a live worker answered every
                 decodable one above). The origin can never serve an
                 engine route: a proxy host answers /zl/ with a 503
                 that says the engine is offline, which is false and
                 misleads operators. Fail closed from the engine;
                 non-route-shaped paths (the embedder app's own
                 assets) keep the #101 passthrough below. */
              return navOutcome(
                e,
                url,
                404,
                "route",
                "zeolite: undecodable legacy route",
              );
            } else {
              /* #101 fallback: a context-less CHILD realm of a proxied page
                 (a blob: challenge iframe/worker has no decodable client
                 URL, and its referrer is opaque) lands here with a
                 root-relative site path - Cloudflare's /cdn-cgi/ challenge
                 scripts are the live case. Passing through makes the
                 origin server answer 404 with no content-type plus
                 nosniff, which MIME-blocks the script and kills the
                 challenge before it boots. Resolve against a live window
                 context ONLY when that home is unambiguous - all live
                 window contexts on one upstream origin (#687: with tabs
                 on different sites the realm cannot be attributed, so
                 fail closed to the passthrough below and never route it
                 to the other tab's site and its cookies). The host shell
                 (top-level window on a non-engine path) keeps the
                 passthrough below so its own assets (/main.js, ...) still
                 serve from dist. Fail closed: unknown client, no open
                 proxied window, ambiguous windows, or any error keeps the
                 old passthrough. */
              const cdnRealmDest = await fallbackRealmDest(
                e.clientId,
                url,
                e.request.method,
              );
              let realmDest = cdnRealmDest;
              if (!realmDest) {
                /* #708 run 20: the unambiguity pool must reflect LIVE
                   window contexts only - a dead client's entry outlives
                   its client and poisons every later pass - so prune
                   (bounded, fail closed) before the nav-realm tier. */
                await pruneDeadWindowContexts(
                  VCTX,
                  self.clients,
                  new Promise((resolve) =>
                    setTimeout(resolve, PRUNE_DEAD_CTX_BUDGET_MS),
                  ),
                );
                realmDest = navRealmDest(
                  VCTX,
                  e.request.method,
                  e.request.mode,
                  e.request.destination,
                  url.pathname,
                  url.search,
                );
              }
              if (realmDest) {
                dest0 = realmDest;
                /* #725: the adopted realm's own committed URL never
                   decodes (a bare same-origin path), so the virtual
                   origin reply would fail closed for it; the seam
                   that resolved its true destination records it. */
                recordRealmOrigin(e.resultingClientId || e.clientId || "", realmDest);
              } else {
                /* #101: the silent passthrough. Neither the client's
                   virtual context nor the referrer names a home for this
                   same-origin path (an unrewritten embed page, a client
                   the context cap dropped, or a child realm the guard
                   never reached), so the browser serves it - on the
                   proxy origin that is a 404. Escape row, not a guess:
                   dest records what the browser will actually request. */
                netLogPush({
                  method: e.request.method,
                  traceId: DIAG.trace(e.resultingClientId || e.clientId),
                  path: url.pathname + url.search,
                  dest: e.request.url,
                  status: 0,
                  rtype: classifyRtype(reqDest(e.request), ""),
                  ms: -1,
                  bytes: -1,
                  verdict: "escape: same-origin unknown home",
                  transport: "browser",
                  detail: { internalUrl: url.pathname + url.search, ttfb: -1 },
                });
                return passthroughFetch(e.request);
              }
            }
          } else {
            dest0 = refDest;
          }
        }
      }
      // Fragments are client-side only. The rewriter keeps them out of the
      // encoded target, but older bundles or hand-built routes may carry
      // one: strip it so a sprite referenced as "...#a", "...#b", "...#c"
      // is one cache key, one wisp destination, one upstream identity.
      const bareDest = dest0.startsWith("http")
        ? dest0.split("#", 1)[0] || dest0
        : dest0;
      // Query string travels outside the encoded destination - engine
      // routes only (see routeCarriesQuery above). A token-encoded
      // query unions with the route search, outer params winning per
      // key (see mergeRouteSearch for the live-strand reasoning).
      let target = routeCarriesQuery && url.search ? mergeRouteSearch(bareDest, url.search) : bareDest;
      /* #53: the single upgrade choke point. Every destination
         shape (rewriter-emitted routes, navguard markers, escaped
         same-origin paths, foreign-origin requests) resolves here
         before cache or transport; mixed-content subresources and
         redirect targets pass the same seam on their own fetch. */
      /* LB #76 HTTPS-only: the error page proceed-anyway link reloads
         the route with zlHttpOk=1. That click exempts the destination
         host from the upgrade for this SW session (never persisted),
         and the marker is stripped so the upstream never sees it. */
      if (url.searchParams.get("zlHttpOk") === "1") {
        httpExemptAdd(target);
        if (routeCarriesQuery && url.search) {
          const q = new URLSearchParams(url.searchParams);
          q.delete("zlHttpOk");
          const qs = q.toString();
          target = qs ? mergeRouteSearch(bareDest, "?" + qs) : bareDest;
        }
      }
      /* #612/#634: a destination whose PATH carries the nav marker is
         never a real site path (page JS resolved the marker against a
         virtual origin); the marker payload IS the destination, and
         the marker URL's own search unions onto it. GET top-level
         navigations redirect once to the visible handle form (the
         marker-branch contract above); everything else serves the
         resolved destination in place. */
      const navPath = markerPathDest(target);
      if (navPath !== null && navPath !== target) {
        if (e.request.method === "GET" && e.request.mode === "navigate" && e.request.destination === "document") {
          const mpClean = queryRoutesEnabled()
            ? navCommitLocation(navPath)
            : null;
          const mpLoc = mpClean ?? buildNavHandleUrl(navPath, NAVH_TTL_MS);
          if (mpLoc) {
            const mptid = DIAG.trace(e.resultingClientId || e.clientId);
            netLogPush({
              method: e.request.method,
              traceId: mptid,
              path: url.pathname + url.search,
              dest: navPath,
              status: 302,
              rtype: classifyRtype(reqDest(e.request), ""),
              ms: 0,
              bytes: 0,
              verdict: "engine: marker-in-path navigation redirected to the visible handle form",
              transport: "engine",
              detail: { internalUrl: mpLoc, ttfb: 0 },
            });
            return new Response(null, { status: 302, headers: { location: mpLoc } });
          }
        }
        target = navPath;
      }
      target = destUpgraded(target);
      /* #52 parity with the server-side anubis bridge: the challenge
         page's return URL was rewritten into an engine route, so the
         pass-challenge request carries redir pointing at the engine
         origin - and the upstream deployment rejects a redirect target
         outside its allowlist (redirect_domain_not_allowed), which
         fails the challenge UI right after it completes. Carry the
         decoded upstream page URL instead; the response hop chain
         maps the redirect back to an engine route through the
         ordinary pipeline. The CHALLENGE event is the log line hosts
         see when this fires. */
      /* #492-class: set when this navigation is a repaired
         pass-challenge handoff; the response seam re-anchors the
         browser instead of committing the parked challenge URL. */
      let challengeReanchor: string | null = null;
      if (isPassChallenge(target)) {
        /* #258: the challenge page's virtual home. The frame's
           established context names the post-redirect final
           destination - the origin an unproxied page would have
           echoed into redir; the request's own route path backs
           the navh-handle fallback. */
        const homeCtx =
          contextOf(VCTX, e.clientId) ?? (await rehydrateClientContext(e.clientId));
        const homeOrigin =
          homeCtx && /^https?:/i.test(homeCtx.targetOrigin) ? homeCtx.targetOrigin : null;
        const fixed = passChallengeRedirFixed(target, self.location.origin, homeOrigin, url.pathname);
        if (fixed && fixed !== target) {
          const ctid = DIAG.trace(e.resultingClientId || e.clientId);
          DIAG.emit({
            requestId: ctid,
            traceId: ctid,
            category: "CHALLENGE",
            cause: "challenge",
            severity: "info",
            stage: "REQUEST_INTERCEPTED",
            message: "pass-challenge redir rewritten to the upstream page URL",
            url: target,
          });
          /* #451: the challenge URL itself was fetched; feed the trace. */
          CAPTCHA_TRACE.observe({ attemptId: ctid, clientId: e.resultingClientId || e.clientId, stage: "BOOTSTRAP_SEEN", url: target, note: "pass-challenge redir rewritten" });
          target = fixed;
          /* #492-class re-anchor: a GET navigation must not park on
             the challenge URL once the handoff is repaired. The
             request's own zlNavh lineage carries the cookie-profile
             root binding into the fresh mint. */
          if (e.request.mode === "navigate" && e.request.method === "GET") {
            const navhTok = queryHandleToken(url.search) ?? stTok;
            const root = navhTok ? decodeNavHandleRoot(navhTok) ?? undefined : undefined;
            challengeReanchor = challengeReanchorUrl(fixed, root);
          }
        }
      }

      /* #112 follow-up: a proxied page can never read its real path
         (window.location.pathname IS the opaque engine route), so page
         JS that builds an absolute URL as <real origin> +
         location.pathname sends our route token upstream as the path
         and the origin answers 404 ("/j/<token> was not found on this
         server" is the live case). The engine holds the key that
         minted that token: dereference an embedded self-route at the
         fetch seam, before anything else shapes the destination. */
      const deref = derefSelfRoute(target, self.location.origin);
      if (deref !== target) {
        const dtid = DIAG.trace(e.resultingClientId || e.clientId);
        DIAG.emit({
          traceId: dtid,
          requestId: dtid,
          category: "REWRITE",
          severity: "info",
          stage: "REQUEST_INTERCEPTED",
          message: "self-route token dereferenced (page JS built origin + location.pathname)",
          url: target,
        });
        target = deref;
      }

      /* #436: resolve the requesting page before widget identity
         correction and before a navigation replaces its client context.
         Initiator: the controlling page destination. Issue #33: the
         client's own virtual context is the primary source (right
         even with an empty referrer); the client URL decode remains
         the fallback (unknown after a restart, for instance). */
      let initiator: string | undefined;
      /* #714: the RAW committed client URL (ctx.currentUrl is the decoded
         virtual one; the referrer is already virtualized) - the source of
         the committed route path that page-computed query params carry. */
      let rawClientUrl: string | undefined;
      try {
        if (e.clientId) {
          const rawClient = await raceBoot(self.clients.get(e.clientId), "raw client url lookup", PRE_DEADLINE_BOUND_MS);
          if (rawClient) rawClientUrl = new URL(rawClient.url, self.location.origin).href;
        }
      } catch { /* rawClientUrl stays unknown */ }
      const ctx =
        contextOf(VCTX, e.clientId) ?? (await rehydrateClientContext(e.clientId));
      if (ctx) initiator = ctx.currentUrl;
      if (initiator === undefined) {
        try {
          if (e.clientId) {
            const client = await raceBoot(self.clients.get(e.clientId), "initiator client lookup", PRE_DEADLINE_BOUND_MS);
            if (client) {
              const cu = new URL(client.url, self.location.origin);
              rawClientUrl = cu.href;
              initiator = decodeClientUrl(cu) ?? undefined;
              /* #633: a page parked past NAVH_TTL_MS keeps its
                 MAC-verified handle; committed navigation still
                 expires honestly, but the initiator is derived
                 context (the #385 trust), so the virtual origin and
                 widget seams recover for long-lived pages instead of
                 degrading every fetch after the first idle kill. */
              if (initiator === undefined && cu.pathname.startsWith(NAVH + "/")) {
                const expired = decodeNavHandlePath(cu.pathname.slice(NAVH.length + 1), {expired: true});
                if (expired !== null) initiator = expired + cu.search;
              }
            }
          }
        } catch {
          /* initiator stays unknown */
        }
      }

      /* #748: a frame navigation's clientId is the frame being
         created, not the parent pane, so neither VCTX nor
         clients.get attributes it; on clean-URL panes the referrer
         carries no decodable token either. The referrer still names
         the parent pane's engine URL: match it against window
         clients (iframes are window clients) and borrow that
         client's context, so every #112-family widget seam (co=,
         ogs, hCaptcha host) rides frame navigations too. No match
         fails closed, exactly like the blocks above. */
      if (
        initiator === undefined &&
        e.request.mode === "navigate" &&
        (e.request.destination === "iframe" || e.request.destination === "frame")
      ) {
        try {
          if (e.request.referrer) {
            const wins = await raceBoot(self.clients.matchAll({ type: "window" }), "initiator frame parent scan", PRE_DEADLINE_BOUND_MS);
            const parent = wins?.find((c) => c.url === e.request.referrer);
            if (parent) {
              const pctx = contextOf(VCTX, parent.id) ?? (await rehydrateClientContext(parent.id));
              if (pctx) initiator = pctx.currentUrl;
            }
          }
        } catch {
          /* initiator stays unknown */
        }
      }

      /* #611: main-surface tab navigation. The pane's own navigation
         (the navguard re-drive) arrives as a minted-handle request
         from the pane's client, whose context was stamped main
         surface at serve time (or restored by the rehydrate above).
         A genuine subframe's own cross-origin link click mints the
         same request shape, but its client was served from a prefix
         route, so the client class is the tiebreaker. Anything
         unknown fails closed to the physical iframe dest. */
      const mainSurfaceNav =
        e.request.mode === "navigate" &&
        reqMintedHandle &&
        ctx?.mainSurface === true;

      /* #714 suspect B: a page-computed query param (batchexecute
         source-path=) carries the committed engine route path because
         the bare location read behind it is LegacyUnforgeable. Rewrite
         such params to the virtual path at the seam the engine owns.
         The referrer is the raw committed client URL (ctx.currentUrl is
         the decoded virtual one, useless here). */
      const committedUrl = rawClientUrl ?? (e.request.referrer || undefined);
      if (committedUrl) target = virtualizeCommittedPathInSearch(target, committedUrl, initiator);

      /* A page-emitted navigation that staples its own location view
         into a query param (hotlink-guard self-redirect chains) names
         the engine origin, which no native page ever sees in its own
         URL. Virtualize engine-origin query values on navigations at
         the seam the engine owns; every other request shape is what
         the page genuinely sent. */
      if (e.request.mode === "navigate") {
        const navQFixed = virtualNavQueryEngineOrigins(target, e.request.referrer, self.location.origin, initiator);
        if (navQFixed !== target) {
          const ntid = DIAG.trace(e.resultingClientId || e.clientId);
          DIAG.emit({
            traceId: ntid,
            requestId: ntid,
            category: "REWRITE",
            severity: "info",
            stage: "REQUEST_INTERCEPTED",
            message: "navigation query engine-origin value virtualized to the page origin",
            url: target,
          });
          target = navQFixed;
        }
      }

      /* #112: the Referer fix alone does not repair the reCAPTCHA
         widget: its JS builds co= from window.location.origin
         (LegacyUnforgeable), so upstream always receives the engine
         origin and the site-key domain check fails. Virtualize a
         co= that names this deployment at the seam the engine owns. */
      const coFixed = virtualRecaptchaCo(target, e.request.referrer, self.location.origin, initiator);
      if (coFixed !== target) {
        const ctid = DIAG.trace(e.resultingClientId || e.clientId);
        DIAG.emit({
          traceId: ctid,
          requestId: ctid,
          category: "CHALLENGE",
          cause: "challenge",
          severity: "info",
          stage: "REQUEST_INTERCEPTED",
          message: "recaptcha co= virtualized to the page origin",
          url: target,
        });
        /* #451: frame navigations are the handshake, other shapes are assets. */
        CAPTCHA_TRACE.observe({ attemptId: ctid, clientId: e.resultingClientId || e.clientId, stage: e.request.destination === "iframe" || e.request.destination === "frame" ? "FRAME_HANDSHAKE" : "ASSET_LOAD", url: target, note: "recaptcha co= virtualized" });
        target = coFixed;
      }

      /* The Google apps widget (ogs.google.com) builds its origin=
         from window.location.origin (LegacyUnforgeable, the #112
         co= class): upstream validation sees the engine origin and
         the 9-dot apps menu never renders. Virtualize an origin=
         that names this deployment at the seam the engine owns. */
      const ogsFixed = virtualOgsOrigin(target, e.request.referrer, self.location.origin, initiator);
      if (ogsFixed !== target) {
        const otid = DIAG.trace(e.resultingClientId || e.clientId);
        DIAG.emit({
          traceId: otid,
          requestId: otid,
          category: "REWRITE",
          severity: "info",
          stage: "REQUEST_INTERCEPTED",
          message: "ogs origin= virtualized to the page origin",
          url: target,
        });
        target = ogsFixed;
      }

      /* #483: Google Identity Services One Tap and OAuth button flows
         carry origin= / ss_domain= constructed from LegacyUnforgeable
         window.location.origin. Repair only values naming this engine
         and only in the provider's /gsi/ request family. */
      const gsiFixed = virtualGsiOrigin(target, e.request.referrer, self.location.origin, initiator);
      if (gsiFixed !== target) {
        const gtid = DIAG.trace(e.resultingClientId || e.clientId);
        DIAG.emit({
          traceId: gtid,
          requestId: gtid,
          category: "REWRITE",
          severity: "info",
          stage: "REQUEST_INTERCEPTED",
          message: "gsi origin parameter virtualized to the page origin",
          url: target,
        });
        target = gsiFixed;
      }

      /* #653/#654: the Google Pay payframe and the legacy OAuth
         iframerpc carry origin= built from LegacyUnforgeable
         window.location.origin the same way; both validate it
         against the client's registered JavaScript origins. Repair
         only values naming this engine and only on these two frame
         endpoints. */
      const gframeFixed = virtualGoogleFrameOrigin(target, e.request.referrer, self.location.origin, initiator);
      if (gframeFixed !== target) {
        const gftid = DIAG.trace(e.resultingClientId || e.clientId);
        DIAG.emit({
          traceId: gftid,
          requestId: gftid,
          category: "REWRITE",
          severity: "info",
          stage: "REQUEST_INTERCEPTED",
          message: "google frame origin parameter virtualized to the page origin",
          url: target,
        });
        target = gframeFixed;
      }

      /* The hCaptcha widget (#433) builds its host= from
         window.location.hostname (LegacyUnforgeable, the #112 co=
         class): hCaptcha validates it against the sitekey's
         registered hostnames, so upstream sees the engine host and
         the widget never renders. Virtualize a host= that names
         this deployment at the seam the engine owns. */
      const hcFixed = virtualHcaptchaHost(target, e.request.referrer, self.location.origin, initiator);
      if (hcFixed !== target) {
        const htid = DIAG.trace(e.resultingClientId || e.clientId);
        DIAG.emit({
          traceId: htid,
          requestId: htid,
          category: "CHALLENGE",
          cause: "challenge",
          severity: "info",
          stage: "REQUEST_INTERCEPTED",
          message: "hcaptcha host= virtualized to the page origin",
          url: target,
        });
        /* #451: frame navigations are the handshake, other shapes are assets. */
        CAPTCHA_TRACE.observe({ attemptId: htid, clientId: e.resultingClientId || e.clientId, stage: e.request.destination === "iframe" || e.request.destination === "frame" ? "FRAME_HANDSHAKE" : "ASSET_LOAD", url: target, note: "hcaptcha host= virtualized" });
        target = hcFixed;
      }

      /* #506: the Twitch embed library builds parent= from
         window.location.hostname (LegacyUnforgeable, the #112 co=
         class): a virtualized page names the engine hostname,
         Twitch validates parent against the domain actually serving
         the embed, and the player iframe is refused. Virtualize a
         parent= that names this deployment at the seam the engine
         owns. */
      const twFixed = virtualTwitchParent(target, e.request.referrer, self.location.origin, initiator);
      if (twFixed !== target) {
        const ttid = DIAG.trace(e.resultingClientId || e.clientId);
        DIAG.emit({
          traceId: ttid,
          requestId: ttid,
          category: "REWRITE",
          severity: "info",
          stage: "REQUEST_INTERCEPTED",
          message: "twitch parent= virtualized to the page origin",
          url: target,
        });
        target = twFixed;
      }

      /* #735: Nevermined's embed widgets (embed.nevermined.app)
         name the embedding page's origin in parentOrigin= built from
         window.location.origin (LegacyUnforgeable, the #112 co=
         class); the vendor validates it against a per-organization
         allowlist, so a virtualized page's engine origin fails the
         widget handshake. Virtualize a parentOrigin= that names this
         deployment at the seam the engine owns. */
      const nmFixed = virtualNeverminedParentOrigin(target, e.request.referrer, self.location.origin, initiator);
      if (nmFixed !== target) {
        const nmid = DIAG.trace(e.resultingClientId || e.clientId);
        DIAG.emit({
          traceId: nmid,
          requestId: nmid,
          category: "REWRITE",
          severity: "info",
          stage: "REQUEST_INTERCEPTED",
          message: "nevermined parentOrigin= virtualized to the page origin",
          url: target,
        });
        target = nmFixed;
      }

      /* #721: YouTube live-chat loaders build embed_domain= from
         window.location.hostname (LegacyUnforgeable, the #112 co=
         class): a virtualized page names the engine hostname,
         YouTube validates embed_domain against the embedding
         page's domain and the chat iframe never opens.
         Virtualize an embed_domain= that names this deployment
         at the seam the engine owns. */
      const ytFixed = virtualYouTubeEmbedDomain(target, e.request.referrer, self.location.origin, initiator);
      if (ytFixed !== target) {
        const tid = DIAG.trace(e.resultingClientId || e.clientId);
        DIAG.emit({
          traceId: tid,
          requestId: tid,
          category: "REWRITE",
          severity: "info",
          stage: "REQUEST_INTERCEPTED",
          message: "youtube embed_domain= virtualized to the page origin",
          url: target,
        });
        target = ytFixed;
      }

      /* #431: MSAL computes redirect_uri from
         window.location.origin (LegacyUnforgeable, the #112 co=
         class), so the AAD authorize request names the engine
         origin and the OAuth round-trip lands on a native
         engine-origin URL the proxy never re-enters (Outlook's
         login chain ends blank). Virtualize a redirect_uri whose
         origin names this deployment at the seam the engine owns. */
      /* #706: the authorize chain's root home. The request's own
         MAC-verified zlNavh lineage names the root browsing
         context, and its established context names the origin the
         chain started from (the app page behind the proxy); the
         authorize seam needs it when the referrer itself is a
         stored login page (the #634 fail-closed case). Absent
         lineage or context keeps the honest null and the #634 rule
         unchanged. */
      let navRootHome: string | null = null;
      const navRootTok = queryHandleToken(url.search);
      if (navRootTok) {
        const navRootId = decodeNavHandleRoot(navRootTok);
        const navRootCtx = navRootId ? contextOf(VCTX, navRootId) : undefined;
        navRootHome =
          navRootCtx && /^https?:/i.test(navRootCtx.targetOrigin) ? navRootCtx.targetOrigin : null;
      }
      const arFixed = virtualAuthorizeRedirect(
        target,
        e.request.referrer,
        self.location.origin,
        initiator,
        navRootHome,
      );
      if (arFixed !== target) {
        const atid = DIAG.trace(e.resultingClientId || e.clientId);
        DIAG.emit({
          traceId: atid,
          requestId: atid,
          category: "REWRITE",
          severity: "info",
          stage: "REQUEST_INTERCEPTED",
          message: "authorize redirect_uri virtualized to the page origin",
          url: target,
        });
        target = arFixed;
      }

      /* #706: the ESTS ssoReload boot loop appends one
         iframe-request-id per boot onto its own url and the
         committed url accumulates them across reload cycles;
         ESTS refuses the duplicated shape with AADSTS9000411 (the
         white ConvergedError page). Last wins: the boot minted the
         freshest id last. Only the Microsoft authorize endpoints
         dedupe; everything else passes byte-unchanged. */
      const irDup = dedupeMsAuthorizeIframeRequestId(target);
      if (irDup !== target) {
        const itid = DIAG.trace(e.resultingClientId || e.clientId);
        DIAG.emit({
          traceId: itid,
          requestId: itid,
          category: "REWRITE",
          severity: "info",
          stage: "REQUEST_INTERCEPTED",
          message: "microsoft authorize iframe-request-id deduplicated (last wins)",
          url: target,
        });
        target = irDup;
      }

      /* #634: the token exchange must present the SAME redirect_uri
         the #431 authorize seam wrote (RFC 6749 4.1.3; AAD enforces
         it with AADSTS50011). MSAL sends it in the urlencoded POST
         body, so the body value is rewritten here with the identical
         match set and the identical honest-fallback rule. A body that
         never reads or never decodes passes through unchanged. */
      let tokenBodyOverride: string | undefined;
      if (
        e.request.method === "POST" &&
        isAuthorizeTokenEndpoint(target) &&
        (e.request.headers.get("content-type") ?? "").includes("application/x-www-form-urlencoded")
      ) {
        try {
          const raw = await e.request.clone().text();
          const fixed = virtualAuthorizeTokenBody(raw, e.request.referrer, self.location.origin, initiator, navRootHome);
          if (fixed !== raw) {
            tokenBodyOverride = fixed;
            const tbid = DIAG.trace(e.resultingClientId || e.clientId);
            DIAG.emit({
              traceId: tbid,
              requestId: tbid,
              category: "REWRITE",
              severity: "info",
              stage: "REQUEST_INTERCEPTED",
              message: "token redirect_uri virtualized to the page origin",
              url: target,
            });
          }
        } catch {
          /* An unreadable body passes through unchanged (no-cors and
             opaque shapes); the honest-fallback rule holds. */
        }
      }

      /* #672 follow-up: the challenge POST names the page host in
         its body (host: window.location.hostname, the same page-side
         reads as the config site=). The body seam mirrors the #634
         token rewrite: only a value naming this deployment is
         repaired, and an unreadable or undecodable body passes
         through unchanged. */
      let cfxBodyOverride: string | undefined;
      if (
        e.request.method === "POST" &&
        isCaptchafoxChallengeUrl(target) &&
        ((e.request.headers.get("content-type") ?? "").includes("application/json") ||
          (e.request.headers.get("content-type") ?? "").includes("application/x-www-form-urlencoded"))
      ) {
        try {
          const raw = await e.request.clone().text();
          const fixed = virtualCaptchafoxChallengeBody(raw, e.request.referrer, self.location.origin, initiator);
          if (fixed !== raw) {
            cfxBodyOverride = fixed;
            const cbid = DIAG.trace(e.resultingClientId || e.clientId);
            DIAG.emit({
              traceId: cbid,
              requestId: cbid,
              category: "CHALLENGE",
              cause: "challenge",
              severity: "info",
              stage: "REQUEST_INTERCEPTED",
              message: "captchafox challenge host virtualized to the page host",
              url: target,
            });
          }
        } catch {
          /* An unreadable body passes through unchanged (no-cors and
             opaque shapes); the honest-fallback rule holds. */
        }
      }

      /* #720: the telemetry body seam - a play.google.com/log or jserror
         POST payload is scrubbed of engine-minted facts (engine origin,
         zlNavh tokens, __zl route markers) exactly like the URL above.
         Text-shaped bodies only; anything else passes through
         unchanged, the same honest-fallback rule as the other body
         overrides. */
      let telBodyOverride: string | undefined;
      if (
        e.request.method === "POST" &&
        isTelemetryBeaconUrl(target) &&
        ((e.request.headers.get("content-type") ?? "").includes("application/json") ||
          (e.request.headers.get("content-type") ?? "").includes("application/x-www-form-urlencoded") ||
          (e.request.headers.get("content-type") ?? "").startsWith("text/"))
      ) {
        try {
          const raw = await e.request.clone().text();
          const telPage = referrerPageUrl(e.request.referrer, initiator);
          let telOrigin: string | null = null;
          try {
            telOrigin = telPage ? new URL(telPage).origin : null;
          } catch {
            telOrigin = null;
          }
          const fixed = scrubTelemetryBody(raw, self.location.origin, telOrigin ?? navRootHome);
          if (fixed !== raw) {
            telBodyOverride = fixed;
            const tbid = DIAG.trace(e.resultingClientId || e.clientId);
            DIAG.emit({
              traceId: tbid,
              requestId: tbid,
              category: "REWRITE",
              severity: "info",
              stage: "REQUEST_INTERCEPTED",
              message: "telemetry beacon body scrubbed of engine origin/tokens (#720)",
              url: target,
            });
          }
        } catch {
          /* An unreadable body passes through unchanged (no-cors and
             opaque shapes); the honest-fallback rule holds. */
        }
      }

      /* #565: the Disqus Universal Embed Code loader names the
         page in t_u= (t_i=) from the document URL (LegacyUnforgeable,
         the #112 co= class): on a virtualized page the parameter
         names this deployment, Disqus validates it against the
         forum's Trusted Domains, and the thread area shows "We
         were unable to load Disqus". Virtualize a t_u=/t_i= whose
         origin names this deployment at the seam the engine owns. */
      const dqFixed = virtualDisqusPageUrl(target, e.request.referrer, self.location.origin, initiator);
      if (dqFixed !== target) {
        const dqid = DIAG.trace(e.resultingClientId || e.clientId);
        DIAG.emit({
          traceId: dqid,
          requestId: dqid,
          category: "REWRITE",
          severity: "info",
          stage: "REQUEST_INTERCEPTED",
          message: "disqus t_u/t_i virtualized to the page url",
          url: target,
        });
        target = dqFixed;
      }

      /* #640: Discourse embed_url= names the engine route from the
         page location (LegacyUnforgeable, the #112 co= class);
         without the repair the embeddable_hosts check fails closed
         with the embed_error view. */
      const deFixed = virtualDiscourseEmbed(target, e.request.referrer, self.location.origin, initiator);
      if (deFixed !== target) {
        const deid = DIAG.trace(e.resultingClientId || e.clientId);
        DIAG.emit({
          traceId: deid,
          requestId: deid,
          category: "REWRITE",
          severity: "info",
          stage: "REQUEST_INTERCEPTED",
          message: "discourse embed_url virtualized to the page url",
          url: target,
        });
        target = deFixed;
      }

      /* #637: the Giscus comments widget loader names the page in
         origin= (backLink=, mapping=url term=) from the cleaned
         location (LegacyUnforgeable, the #112 co= class): on a
         virtualized page the parameter names this deployment,
         giscus validates it against the site's giscus.json origins
         and refuses the widget frame. Virtualize a parameter whose
         URL names this deployment at the seam the engine owns. */
      const gcFixed = virtualGiscusOrigin(target, e.request.referrer, self.location.origin, initiator);
      if (gcFixed !== target) {
        const gtid = DIAG.trace(e.resultingClientId || e.clientId);
        DIAG.emit({
          traceId: gtid,
          requestId: gtid,
          category: "REWRITE",
          severity: "info",
          stage: "REQUEST_INTERCEPTED",
          message: "giscus origin virtualized to the page url",
          url: target,
        });
        target = gcFixed;
      }

      /* #727: the utterances comments widget names the page in
         origin= on utterances.html (LegacyUnforgeable, the #112
         co= class): the frame validates it against the repo's
         utterances.json origins and refuses every comment post on
         a virtualized page. Virtualize a parameter whose URL names
         this deployment at the seam the engine owns. */
      const utFixed = virtualUtterancesOrigin(target, e.request.referrer, self.location.origin, initiator);
      if (utFixed !== target) {
        const utid = DIAG.trace(e.resultingClientId || e.clientId);
        DIAG.emit({
          traceId: utid,
          requestId: utid,
          category: "REWRITE",
          severity: "info",
          stage: "REQUEST_INTERCEPTED",
          message: "utterances origin virtualized to the page url",
          url: target,
        });
        target = utFixed;
      }

      /* #509: the Telegram Login widget loader builds
         oauth.telegram.org/auth with an origin= minted from
         window.location.origin (LegacyUnforgeable, the #112 co=
         class); Telegram validates it against the bot registered
         Allowed URLs and answers NOT_AUTHORIZED for the engine
         origin. Virtualize an origin= naming this deployment at
         the seam the engine owns; return_to is the redirect-target
         class and stays out of scope. */
      const tgFixed = virtualTelegramOrigin(target, e.request.referrer, self.location.origin, initiator);
      if (tgFixed !== target) {
        const tgid = DIAG.trace(e.resultingClientId || e.clientId);
        DIAG.emit({
          traceId: tgid,
          requestId: tgid,
          category: "REWRITE",
          severity: "info",
          stage: "REQUEST_INTERCEPTED",
          message: "telegram origin= virtualized to the page origin",
          url: target,
        });
        target = tgFixed;
      }

      /* #605: the Persona KYC widget iframe (bridge.withpersona.com
         /widget) carries an iframe-origin= built by page JS from
         window.location.origin (LegacyUnforgeable, the #112 co=
         class): Persona validates it against the inquiry template's
         Domain Manager allowlist, so a virtualized page names the
         engine origin and the widget document is refused with
         X-Frame-Options deny. Virtualize an iframe-origin= that names
         this deployment at the seam the engine owns; this repairs the
         request identity the allowlist validates, it does not add
         any site to a customer's allowlist. */
      const poFixed = virtualPersonaIframeOrigin(target, e.request.referrer, self.location.origin, initiator);
      if (poFixed !== target) {
        const poid = DIAG.trace(e.resultingClientId || e.clientId);
        DIAG.emit({
          traceId: poid,
          requestId: poid,
          category: "REWRITE",
          severity: "info",
          stage: "REQUEST_INTERCEPTED",
          message: "persona iframe-origin virtualized to the page origin",
          url: target,
        });
        target = poFixed;
      }

      /* #672: the CaptchaFox widget loader names the page in
         site= (window.location.origin plus location.pathname,
         LegacyUnforgeable reads, the #112 co= class): the config
         endpoint validates site= against the sitekey's registered
         site and answers 402 site-not-allowed for the engine
         origin, so the widget never renders. Virtualize a site=
         whose origin names this deployment at the seam the engine
         owns. */
      const cfxFixed = virtualCaptchafoxSite(target, e.request.referrer, self.location.origin, initiator);
      if (cfxFixed !== target) {
        const cfxid = DIAG.trace(e.resultingClientId || e.clientId);
        DIAG.emit({
          traceId: cfxid,
          requestId: cfxid,
          category: "CHALLENGE",
          cause: "challenge",
          severity: "info",
          stage: "REQUEST_INTERCEPTED",
          message: "captchafox site= virtualized to the page url",
          url: target,
        });
        target = cfxFixed;
      }

      /* #669: the VK Open API loader names the embedding page in
         url= on the widget endpoints (location.href and
         location.protocol + "//" + location.host shapes) and in
         location= on the auth transport (window.location.hostname)
         - LegacyUnforgeable reads, the #112 co= class. VK validates
         the named domain against the app's registered base domain
         and the widget renders the base-domain error instead of the
         widget. Virtualize values that name this deployment at the
         seam the engine owns. */
      const vkFixed = virtualVkWidgetUrl(target, e.request.referrer, self.location.origin, initiator);
      if (vkFixed !== target) {
        const vkid = DIAG.trace(e.resultingClientId || e.clientId);
        DIAG.emit({
          traceId: vkid,
          requestId: vkid,
          category: "REWRITE",
          severity: "info",
          stage: "REQUEST_INTERCEPTED",
          message: "vk widget url=/location= virtualized to the page url",
          url: target,
        });
        target = vkFixed;
      }

      /* #673: the Yandex SmartCaptcha widget pages name the
         embedding page in host= and href= (LegacyUnforgeable
         location reads, the #112 co= class): the widget validates
         host= against the captcha's allowed-domain list and
         renders the wrong-domain error for the engine origin,
         which no registration can ever list. Virtualize values
         that name this deployment at the seam the engine owns. */
      const ynxFixed = virtualYandexCaptchaUrl(target, e.request.referrer, self.location.origin, initiator);
      if (ynxFixed !== target) {
        const ynxid = DIAG.trace(e.resultingClientId || e.clientId);
        DIAG.emit({
          traceId: ynxid,
          requestId: ynxid,
          category: "CHALLENGE",
          cause: "challenge",
          severity: "info",
          stage: "REQUEST_INTERCEPTED",
          message: "yandex smartcaptcha host=/href= virtualized to the page",
          url: target,
        });
        target = ynxFixed;
      }

      /* #720: telemetry beacons (play.google.com/log, jserror,
         gen_204?err=) must not carry engine-minted facts - the engine
         origin, a zlNavh token, or a __zl route marker - upstream where
         the sign-in risk engine can correlate them with the identifier
         RPC. The engine origin is rewritten to the page's virtual
         origin (the value the page itself sees); tokens and markers are
         stripped. Narrow class only; a clean beacon passes byte-identical. */
      if (isTelemetryBeaconUrl(target)) {
        const telPage = referrerPageUrl(e.request.referrer, initiator);
        let telOrigin: string | null = null;
        try {
          telOrigin = telPage ? new URL(telPage).origin : null;
        } catch {
          telOrigin = null;
        }
        telOrigin = telOrigin ?? navRootHome;
        const telFixed = scrubTelemetryUrl(target, self.location.origin, telOrigin);
        if (telFixed !== target) {
          const tid = DIAG.trace(e.resultingClientId || e.clientId);
          DIAG.emit({
            traceId: tid,
            requestId: tid,
            category: "REWRITE",
            severity: "info",
            stage: "REQUEST_INTERCEPTED",
            message: "telemetry beacon scrubbed of engine origin/tokens (#720)",
            url: telFixed,
          });
          target = telFixed;
        }
      }

      /* #129: challenge-widget frames stay engine-routed. The #120
         policy redirected these navigations provider-direct, which
         was an IP leak (the #32 class) AND left the widget
         cross-origin with the embedder, so the widget's postMessage
         back to the page was dropped by the browser and the
         challenge spun forever. #128 now delivers same-site frame
         messages with the intended virtual origin, so the frame
         stays on the engine: the user's IP never reaches the
         challenge host, and the co= virtualization above rides the
         engine-routed request so the site-key domain check still
         passes. Detection and human solving only - the challenge
         itself is never solved or bypassed; the diag row below is
         observability, not policy. */
      if (
        e.request.mode === "navigate" &&
        (e.request.destination === "iframe" || e.request.destination === "frame") &&
        isChallengeFrameUrl(target)
      ) {
        const rtid = DIAG.trace(e.resultingClientId || e.clientId);
        DIAG.emit({
          traceId: rtid,
          requestId: rtid,
          category: "CHALLENGE",
          cause: "challenge",
          severity: "info",
          stage: "REQUEST_INTERCEPTED",
          message: "challenge widget frame engine-routed (#129)",
          url: target,
        });
        /* #451: the challenge iframe/frame navigation was observed. */
        CAPTCHA_TRACE.observe({ attemptId: rtid, clientId: e.resultingClientId || e.clientId, stage: "FRAME_HANDSHAKE", url: target, note: "challenge widget frame engine-routed" });
      }
      /* #451 follow-up: the request seam for non-navigation
         challenge traffic. A verify-family request is the
         SUBMISSION stage and stays URL-less (the sitekey rides
         the provider path; the provider field carries the
         classification); every other challenge-host request is
         the ASSET_LOAD stage. ClientId correlation merges these
         into the frame attempt the merge window holds open. */
      if (e.request.mode !== "navigate") {
        const provider = challengeHostHint(target);
        if (provider) {
          const verify = isCaptchaVerifyUrl(target);
          CAPTCHA_TRACE.observe({
            clientId: e.resultingClientId || e.clientId,
            provider,
            stage: verify ? "SUBMISSION" : "ASSET_LOAD",
            ...(verify ? {} : { url: target }),
            note: verify ? "verify-family request observed" : "challenge asset request observed",
          });
        }
      }

      /* #416 slice 1: the decoded destination of an engine-route
         hijack, recaptured before any gate could strand or serve
         the shell document itself. */
      const shellEsc = await shellHijack(target);
      if (shellEsc) return shellEsc;

      if (siteDisabled(target)) {
        /* #31: a disabled-site navigation lands on the error page
           ("blocked"), not a bare 403 strand. */
        return navOutcome(e, url, 403, "blocked", "zeolite: site disabled for this engine");
      }

      /* Issue #33: serving a document or worker script from a decodable
         engine route establishes the new client's virtual context
         atomically (built whole, one Map.set: rule 6). Navigations record
         under resultingClientId (the new document client); worker script
         loads record under the worker's own reserved client, so worker
         requests inherit an explicit context, never a page referrer
         (rule 5). Subresource routes never touch the entry. */
      /* #531 SRI: document rewrites feed this collector; expectations
         bind to the resulting document client. */
      const docSri = (abs: string, integrity: string): void => {
        const c = e.resultingClientId || e.clientId;
        if (c) sriNote(SRI, c, abs, integrity);
      };
      /* #554 import maps: document rewrites feed this collector. The
         registry is keyed by the page-space URL of the page - the
         DECODED navigation target, not e.request.url (that is the
         engine route the browser navigated; its origin is the proxy,
         and scope keys normalized against it would live on the engine
         origin while every importer URL the worker seams match is
         page-space, so no scope could ever apply). The module-worker
         serve seams recover that key by decoding the worker request
         referrer route with the same codec. */
      const docMap = (body: string): void => {
        if (e.request.mode !== "navigate") return;
        const pk = pageKeyOf(target, self.location.origin);
        if (pk) importmapNote(MAPS, pk, body);
      };

      if (e.request.mode === "navigate" || isWorkerDestination(e.request.destination)) {
        const newClient = e.resultingClientId || e.clientId;
        /* Stored-handle transport: a proxied document's committed URL is
           host-shaped, so the sender gate needs this registry mark. */
        if (e.request.mode === "navigate") markProxiedClient(newClient);
        /* #596: the destination decides the client kind the guest
           clients facade reports (window vs worker shapes). */
        const clientKind = e.request.destination === "worker" || e.request.destination === "sharedworker" ? e.request.destination : "window";
        /* #611: a document served from a minted navigation handle is
           the browsing pane's main surface (or an engine-minted
           popup): record the surface class with the context so the
           client's own next navigation stamps Sec-Fetch-Dest
           document. Worker scripts never ride handle routes, and a
           genuine subframe's src is a prefix route, so the flag
           fails closed for both. */
        /* #708 run 12: destination "iframe" means the new context's
           client is a nested subframe; the tiered nav-realm pass
           needs to know so one cross-origin subframe cannot make
           the tab's pool ambiguous. */
        /* #708 run 21: resolve the vouch once per request, only for
           minted iframe navigations (the pane and the widget class
           both commit this shape): the initiator's own vouched
           context (the pane re-drive chain), or the token's
           rootClientId provenance (the #41 host mint, or a vouched
           zl:mint propagation; a path-shaped NAVH request carries
           the root inside the path token and falls to the
           initiator chain, fail closed). The #611 shape answers
           Sec-Fetch, never this - run 21's CheckConnection widget
           carried mainSurface true and poisoned the tier. */
        if (reqMintedHandle && e.request.destination === "iframe") {
          surfaceVouched = await vouchesBrowsingSurface(
            VCTX,
            self.clients,
            new Promise((resolve) => setTimeout(resolve, VOUCH_SURFACE_BUDGET_MS)),
            qHandle?.rootClientId,
            e.clientId,
            self.location.origin,
          );
        }
        const estCtx = newClient
          ? establishContext(VCTX, newClient, target, clientKind, reqMintedHandle, e.request.destination === "iframe", surfaceVouched)
          : null;
        /* #831: settle the pending context promise armed at navigation start */
        if (newClient) settleVctxPending(newClient, estCtx);
        if (estCtx) {
          capContexts(VCTX, VCTX_CAP);
          /* #451: broadcast this document's virtual origin under every
             engine URL it can commit (codec route and query-route clean
             URL) so recipient pages can relabel message-event origins of
             senders that serve verbatim and carry no __zlVO marker. */
          if (e.request.mode === "navigate") {
            try {
              const vo = new URL(target).origin;
              const tu = new URL(target);
              const clean = self.location.origin + tu.pathname + tu.search;
              /* #451: also the codec-encoded form of the origin - page-side
                 URL literals for this origin were rewritten to exactly that
                 route string, so widget origin checks compare against it. */
              const voRoute = self.location.origin + encodeDest(vo);
              void self
                .clients.matchAll({ type: "window" })
                .then((cs) => {
                  for (const wc of cs) {
                    try {
                      wc.postMessage({ type: "zl:frameVO", keys: [e.request.url, clean], vo, voRoute });
                    } catch { /* a dead client drops the push */ }
                  }
                })
                .catch(() => { /* matchAll failure: no push, pages fall back */ });
            } catch { /* unparseable target: no push */ }
          }
        }
        /* #531: the stale page's expectations must not gate the next
           document's subresources. */
        if (e.request.mode === "navigate") {
          sriClearClient(SRI, newClient);
          /* #527: the new document never inherits the previous page's
             CSP plan. Until the served document installs a fresh
             plan, its client is honestly unenforced. */
          cspClearClient(CSPREG, newClient);
          /* #554: a fresh document owns fresh import maps. Drop the
             previous document's merged state for this page key now;
             the response phase re-records this document's maps in
             order. Without the reset, a re-served page would merge
             with its predecessor's leftovers, which no browser does.
             Same key space as docMap: the decoded target, not the
             engine route. */
          const navMapKey = pageKeyOf(target, self.location.origin);
          if (navMapKey) importmapReset(MAPS, navMapKey);
        }
      }

      /* #477 P3: fetch bridging into the guest realm. The request has
         decoded to its real virtual-site URL and passed the
         disabled-site gate; if a running guest service worker owns
         that URL scope, the engine asks it first under the hard
         250 ms fail-closed budget. A handled guest answer becomes the
         served Response verbatim minus privileged cookie headers (an
         invalid status/body combination fails closed); every other
         outcome falls through to the ordinary engine path unchanged.
         Recursion is provably impossible: guests reach the network only
         through the #538 bridge over upstreamFetch, which never enters
         handleFetch, so a guest answer never originates a guest
         dispatch, and the pending-id one-shot marker consumes exactly
         one response per dispatch. An already-aborted request never
         reaches the guest. */
      if (!(e.request.signal && e.request.signal.aborted)) {
        try {
          const gHeaders: Record<string, string> = {};
          for (const [hk, hv] of e.request.headers) gHeaders[hk] = hv;
          const gOutcome = await guestDispatchFetchForUrl(target, {
            url: target,
            method: e.request.method,
            headers: gHeaders,
            destination: e.request.destination || undefined,
            mode: e.request.mode,
            clientId: e.resultingClientId || e.clientId || undefined,
          });
          if (gOutcome.handled) {
            const gH = new Headers(gOutcome.headers);
            /* A guest response must not stamp cookies onto the engine
               origin; virtual-site cookies belong to the jar at request
               time. */
            gH.delete("set-cookie");
            gH.delete("set-cookie2");
            try {
              const gResp = new Response(gOutcome.body, { status: gOutcome.status, headers: gH });
              const gt = DIAG.trace(e.resultingClientId || e.clientId);
              DIAG.emit({
                traceId: gt,
                requestId: gt,
                category: "SERVICE_WORKER",
                severity: "info",
                stage: "REQUEST_INTERCEPTED",
                message: "guest fetch handler served the request (#477 P3)",
                url: target,
              });
              return gResp;
            } catch {
              /* Invalid status/body combination fails closed below. */
            }
          }
        } catch {
          /* Guest bridging never breaks the ordinary engine path. */
        }
      }

      return (async () => {
        const t0 = Date.now();
        /* #713: the netlog detail must prove the wire voice. wireShot
           snapshots the FINAL outgoing header set at the #521 seam
           (rules, DNR, identity profile and jar applied) and tSend
           stamps the dispatch moment; mkDetail attaches both. Cache
           hits and pre-dispatch failures never set them: no upstream
           request, no wire record, which is the honest shape. */
        let wireShot: Record<string, string> | undefined;
        let tSend = 0;
        /* Debugger wave slice 3 (#717): with body capture armed, the
           first 16KB of the outgoing upstream body, recorded after
           surgery at the dispatch seam. */
        let bodyShot: string | undefined;
        const traceId = DIAG.trace(e.resultingClientId || e.clientId);
        DIAG.stage(traceId, "REQUEST_INTERCEPTED", { url: target });
        /* #745 pin 277: feed the navigation-loop detector on every
           navigate-mode request, so a reload-spamming document gets a
           loop row in its OWN scoped export (the trace carries this
           navigation's client id). */
        if (e.request.mode === "navigate") {
          recordNavigation(target, e.resultingClientId || e.clientId, traceId, e.request.destination, e.request.headers.get("sec-fetch-user") === "?1");
          /* #745 follow-up: break a self-reloading document loop. Once
             the detector fires for this destination, further document
             navigations get the pause interstitial (one-shot manual
             bypass via zl:navLoopBypass) instead of another upstream
             proxy of the same document. Pin 284: gate on DOC_DESTS, not
             destination === "document" - the looping pane is an iframe,
             whose navigation destination is "iframe", so the document-only
             gate never fired in the pane (probe24-27: 29 reloads, 0 breaks). */
          if (DOC_DESTS.has(e.request.destination) && navLoopBlocked(target)) {
            DIAG.emit({
              traceId,
              requestId: traceId,
              category: "NAVIGATION",
              severity: "warning",
              stage: "REQUEST_INTERCEPTED",
              message:
                "reload loop broken: served the pause interstitial instead of proxying another navigate to " +
                target + " (#745 follow-up)",
              technicalReason:
                "same-destination navigate-mode requests repeated inside the loop window; the page reloads itself (navigation entry type reload)",
              url: target,
            });
            return new Response(navLoopBreakHtml(target), {
              status: 200,
              headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
            });
          }
        }

        /* Issue #34: a foreign-origin request has no engine-local path;
           the full URL is its internal identity (and the netLog path). */
        const internalUrl = foreign ? url.href : url.pathname + url.search;
        const initiatorType = requestInitiator(e.request);
        const mkDetail = (resp?: Response): NetDetail => {
          const d: NetDetail = {
            internalUrl,
            ttfb: Date.now() - t0,
            initiator,
            initiatorType,
            reqHeaders: flatRed(e.request.headers),
          };
          /* #713: attach the wire snapshot and the pre-dispatch stage
             when this request actually dispatched upstream. */
          if (wireShot) d.wireHeaders = wireShot;
          if (tSend) d.stages = { pre: tSend - t0 };
          if (bodyShot !== undefined) d.requestBody = bodyShot;
          if (foreign) d.crossOrigin = true;
          if (resp) {
            d.respHeaders = flatRed(resp.headers);
            /* Issue #10: set-cookie never survives Response construction
               (fetch spec: forbidden response-header name); the jar view
               carries it instead. */
            const jh = jarHeaders(resp);
            const getSetCookie = (jh as Headers & { getSetCookie?: () => string[] }).getSetCookie;
            const setCookies = typeof getSetCookie === "function" ? getSetCookie.call(jh) : [];
            if (setCookies.length) d.cookies = setCookies.map((c) => c.split("=", 1)[0]);
          }
          return d;
        };
        /* NativeTransit decision: pre-fetch classification from the
           destination scheme + request destination; refined with the
           actual content type once the response arrives. */
        const dest = reqDest(e.request);
        let decision = decideTransport(target, dest);
        /* webNavigation.onBeforeNavigate: navigation-mode requests
           report the interception itself, before any cache or upstream
           work. */
        if (e.request.mode === "navigate") WEBNAV.beforeNavigate(target);
        /* Shared webRequest details for every hook below. #288: the
           response-stage hooks (headersReceived/completed/errorOccurred)
           must describe the URL the response actually came from, not
           the pre-redirect target; lastHopUrl tracks the final hop for
           the error path outside the try. */
        const wrTypeOf = wrType(dest);
        const wrDetails = {
          requestId: traceId,
          url: target,
          method: e.request.method,
          type: wrTypeOf,
          /* #702: honest request-to-tab attribution. The initiating
             page's virtual URL (or the navigation target on a
             main-frame load) is matched exactly against the UI tab
             registry; -1 when no known tab owns the request. */
          tabId: wrTabFor(initiator, wrTypeOf === "main_frame" ? target : undefined),
          ...(wrTypeOf === "main_frame" ? { frameId: 0, parentFrameId: -1 } : {}),
          timeStamp: Date.now(),
        };
        let lastHopUrl = target;
        /* #521: declarativeNetRequest evaluates before webRequest. A
           block from any extension cancels the request before cache,
           rules and transport on the same 403 blocked strand the
           webRequest path uses; allow only carves exceptions out of
           the same extension's own rules, so the cross-extension
           verdict is block-or-nothing. Slice 2: a redirect verdict
           re-enters this pipeline with the target reassigned to the
           redirect destination (re-proxied, never a native
           navigation), bounded by DNR_REDIRECT_HOPS re-evaluations.
           webRequest listeners keep seeing the URL the page asked
           for; the redirect is engine-internal. */
        let dnrTarget = target;
        let dnrHops = 0;
        for (;;) {
          const dnrVerdict = await DNR.decideRequestVerdict({ ...wrDetails, url: dnrTarget, initiator });
          if (dnrVerdict.kind === "none") break;
          if (dnrVerdict.kind === "block") {
            DIAG.emit({
              category: "BLOCKED",
              cause: "blocked",
              severity: "info",
              message: "request cancelled by extension declarativeNetRequest",
              stage: "REQUEST_INTERCEPTED",
              url: dnrTarget,
              traceId,
              requestId: traceId,
            });
            const dnrDecision: TransitDecision = { mode: "Blocked", reason: "BLOCKED_DNR" };
            netLogPush({
              method: e.request.method, traceId,
              path: internalUrl,
              dest: dnrTarget,
              status: 403,
              rtype: classifyRtype(dest, ""),
              ms: Date.now() - t0,
              bytes: -1,
              verdict: "blocked",
              transport: dnrDecision.mode,
              fallbackReason: reasonOf(dnrDecision),
              detail: mkDetail(),
            });
            return navOutcome(e, url, 403, "blocked", "zeolite: request blocked by declarativeNetRequest");
          }
          /* #521 slice 2: redirect. The new destination becomes the
             proxied target; re-evaluation is bounded so a redirect
             cycle degrades to proceeding with the last target plus a
             warning row, never an unbounded loop. */
          dnrHops++;
          if (dnrHops > DNR_REDIRECT_HOPS) {
            DIAG.emit({
              category: "REWRITE",
              severity: "warning",
              message: "declarativeNetRequest redirect hop cap reached; proceeding with the last target",
              url: dnrTarget,
              technicalReason: "hops=" + dnrHops,
            });
            break;
          }
          DIAG.emit({
            category: "REWRITE",
            severity: "info",
            message: "request redirected by extension declarativeNetRequest",
            url: dnrTarget,
            technicalReason: "to=" + dnrVerdict.url,
          });
          dnrTarget = dnrVerdict.url;
        }
        if (dnrTarget !== target) {
          target = dnrTarget;
          /* The transport decision was computed from the pre-redirect
             destination; the redirect changed it, so it is recomputed
             on the same seam. The destination classification (dest)
             deliberately stays the original request's: the rule
             matched on what the page asked for. */
          decision = decideTransport(target, dest);
        }
        /* webRequest.onBeforeRequest: a blocking listener can cancel the
           request before cache or transport. */
        if (WEBREQ.beforeRequest(wrDetails)) {
          DIAG.emit({
            category: "BLOCKED",
            cause: "blocked",
            severity: "info",
            message: "request cancelled by extension webRequest",
            stage: "REQUEST_INTERCEPTED",
            url: target,
            traceId,
            requestId: traceId,
          });
          /* Issue E: no transitRecord on blocked exits - a cancelled
             request never completed, so it must not count as
             NativeTransit; the netLog row below carries the block. */
          /* #94: the deny is an explicit transit decision, not just a
             verdict string: the row reads the same discriminated
             model the transport decision uses. */
          const webreqDecision: TransitDecision = { mode: "Blocked", reason: "BLOCKED_WEBREQUEST" };
          netLogPush({
            method: e.request.method, traceId,
            path: internalUrl,
            dest: target,
            status: 403,
            rtype: classifyRtype(dest, ""),
            ms: Date.now() - t0,
            bytes: -1,
            verdict: "blocked",
            transport: webreqDecision.mode,
            fallbackReason: reasonOf(webreqDecision),
            detail: mkDetail(),
          });
          return navOutcome(e, url, 403, "blocked", "zeolite: request blocked by extension");
        }
        /* Phase 1 (1.1 Oxide): rules engine + interception API. Data
           rules first, then programmatic handlers; a block from either
           wins, before cache and transport. See docs/interception.md. */
        const [engineRules, policy] = await Promise.all([loadRules(), loadPolicy()]);
        const rtype = classifyRtype(dest, "").toLowerCase() as ResourceType;
        /* #135/#136: compatibility policy. A matching rule upgrades
           the default native decision onto the rewrite path; native
           is already the default and required rewrites cannot be
           demoted, so the upgrade is the only effect. */
        const policyRule = behaviorMatch(policy, target, rtype);
        if (policyRule && policyRule.route === "rewrite" && decision.mode === "NativeTransit") {
          decision = {
            mode: "RewriteFallback",
            reason: "POLICY_REWRITE",
            ruleId: policyRule.id,
          };
          traceDecision({
            subsystem: "policy",
            rule: policyRule.id,
            original: target,
            result: "rewrite",
            resource: rtype,
            traceId,
          });
        }
        const ruleDec = applyRules(engineRules, target, rtype, initiator, e.request.destination);
        const kinds: Exclude<InterceptKind, "response">[] = ["request"];
        if (e.request.mode === "navigate") kinds.push("navigation");
        if (rtype === "worker") kinds.push("worker");
        if (rtype === "websocket") kinds.push("websocket");
        if (rtype === "fetch") kinds.push("fetch");
        const flatReq = extensionRequestHeaders(e.request.headers);
        const ic = runRequestInterception(kinds, {
          url: ruleDec.url ?? target,
          method: e.request.method,
          rtype,
          headers: flatReq,
        });
        const extraHeaders: Record<string, string> = {
          ...(ruleDec.headers ?? {}),
          ...(ic.headers ?? {}),
        };
        /* 1.2 Halide: opt-in rewrite tracing at the decision seams.
           Zero allocation while tracing is off. */
        if (ruleDec.action === "block")
          traceDecision({ subsystem: "rules", rule: ruleDec.matched, original: target, result: ruleDec.ghosteryRedirect ? "redirected" : "blocked", resource: rtype, traceId });
        if (ic.block)
          traceDecision({ subsystem: "intercept", original: target, result: "blocked", resource: rtype, traceId });
        if (ruleDec.url)
          traceDecision({ subsystem: "rules", rule: "rewrite", original: target, result: ruleDec.url, resource: rtype, traceId });
        if (ic.url)
          traceDecision({ subsystem: "intercept", original: target, result: ic.url, resource: rtype, traceId });
        if (ruleDec.action === "block" || ic.block) {
          const ghosteryResponse =
            ruleDec.ghosteryRedirect && !ic.block
              ? ghosteryRedirectResponse(ruleDec.ghosteryRedirect, e.request.credentials, e.request.method)
              : null;
          DIAG.emit({
            category: "BLOCKED",
            cause: "blocked",
            severity: "info",
            message:
              ghosteryResponse
                ? "request fulfilled by Ghostery redirect (" + (ruleDec.matched ?? "") + ")"
                : "request blocked by " +
                  (ruleDec.action === "block"
                    ? "rules (" + (ruleDec.matched ?? "") + ")"
                    : "intercept handler"),
            stage: "REQUEST_INTERCEPTED",
            url: target,
            traceId,
            requestId: traceId,
          });
          /* #94: the deny is an explicit transit decision (rules vs
             programmatic intercept gate). */
          const blockDecision: TransitDecision = { mode: "Blocked", reason: ruleDec.action === "block" ? "BLOCKED_RULES" : "BLOCKED_INTERCEPT" };
          /* Issue E: no transitRecord - blocked, never completed (the
             netLog row carries the block). */
          netLogPush({
            method: e.request.method, traceId,
            path: internalUrl,
            dest: target,
            status: ghosteryResponse ? 200 : e.request.mode === "navigate" ? 403 : 0,
            rtype: rtype.toUpperCase(),
            ms: Date.now() - t0,
            bytes: -1,
            verdict: ghosteryResponse
              ? "redirect:ghostery"
              : ruleDec.action === "block"
                ? "blocked:rules"
                : "blocked:intercept",
            transport: ghosteryResponse ? "engine" : blockDecision.mode,
            fallbackReason: ghosteryResponse ? undefined : reasonOf(blockDecision),
            detail: mkDetail(ghosteryResponse ?? undefined),
          });
          if (ghosteryResponse) {
            WEBREQ.completed({ ...wrDetails, statusCode: 200 });
            if (e.request.mode === "navigate") {
              WEBNAV.committed(target);
              HISTORY.noteVisit(target);
              WEBNAV.completed(target);
            }
            return ghosteryResponse;
          }
          /* #500: a real blocker fails the request at the network level
             (ERR_BLOCKED_BY_CLIENT; fetch rejects with TypeError).
             Block-tester probes count only rejections, and a page
             cannot distinguish the synthetic 403 from a real origin
             403, so non-navigate blocked requests answer with a
             network error; navigations keep the honest engine page. */
          if (e.request.mode !== "navigate") {
            /* #643: the first block per (client, destination) posts the
               page console marker; a blocked endpoint retry storm stays
               readable as a deliberate engine decision. */
            blockedPageNotice(e.clientId, target, ruleDec.action === "block" ? "rules" : "intercept");
            return Response.error();
          }
          return navOutcome(e, url, 403, "blocked", "zeolite: request blocked");
        }
        if (ruleDec.url || ic.url) target = destUpgraded(ic.url ?? ruleDec.url ?? target);

        /* #527: engine-side CSP enforcement at the fetch seam. The
           requesting client's document carried an upstream
           source-list policy the browser cannot be handed safely
           (shared engine origin), so the engine enforces it against
           the decoded upstream URL - the same truth a direct browser
           matches its policy against. Blocked loads answer a network
           error, the exact shape a direct CSP violation produces.
           Pre-cache and pre-transport: a blocked load never reaches
           upstream or the page cache. Directives whose lists carry
           nonce/hash/strict-dynamic tokens stay unenforced (the
           engine cannot verify an element nonce at this seam); the
           degrade is a false allow, never a false block. */
        if (e.request.mode !== "navigate" && !isWorkerDestination(e.request.destination)) {
          const cspDec = cspGate(CSPREG, e.clientId, dest, target);
          if (cspDec.blocked) {
            DIAG.emit({
              category: "BLOCKED",
              cause: "blocked",
              severity: "info",
              stage: "REQUEST_INTERCEPTED",
              message: "request blocked by upstream CSP (" + cspDec.directive + ")",
              url: target,
              traceId,
              requestId: traceId,
            });
            const cspDecision: TransitDecision = { mode: "Blocked", reason: "BLOCKED_CSP" };
            netLogPush({
              method: e.request.method,
              traceId,
              path: internalUrl,
              dest: target,
              status: 0,
              rtype: rtype.toUpperCase(),
              ms: Date.now() - t0,
              bytes: -1,
              verdict: "blocked:csp",
              transport: cspDecision.mode,
              fallbackReason: reasonOf(cspDecision),
            });
            /* #643: the CSP seam answers the same bare network error;
               the marker fires once per (client, destination). */
            blockedPageNotice(e.clientId, target, "csp");
            return Response.error();
          }
        }

        /* Cache-first for proxied GETs. #179: a credential-bearing
           request (Authorization or a jar cookie for the target)
           never serves from the shared page cache.
           zl:reloadBypass (#211, LB): an armed one-shot bypass is
           consumed by a document GET, which skips the page cache
           and takes the live upstream path. */
        const bypassArmed = e.request.mode === "navigate" && reloadBypassArmed();
        if (bypassArmed) setReloadBypass(false);
        if (
          e.request.method === "GET" &&
          !bypassArmed &&
          !requestHasCredentials(e.request, target, cookieClientId)
        ) {
          const hit = await raceBoot(pageCacheMatch(e.request, (p) => e.waitUntil(p), { clientId: cookieClientId, initiator: initiator ?? undefined, navigation: e.request.mode === "navigate" }), "page cache match", PRE_DEADLINE_BOUND_MS);
          /* A cache entry may predate CSP opt-in and has already lost
             the upstream CSP during header sanitation. For HTML
             documents, opt-in CSP must fetch the live response rather
             than silently serve a CSP-free cached copy. */
          if (hit && !(experimentalEnabled("cspTranslation") && DOC_DESTS.has(dest.toLowerCase()))) {
            /* #487: one conservative planner for cache and live responses.
               MIME, KDL behavior, and CDN-CGI gates must not diverge
               between first load and reload. */
            const plan = planResponseTransit(decision, hit.headers.get("content-type") ?? "", dest, target, policyRule, hit.headers);
            const dec = plan.decision;
            if (experimentalEnabled("adaptiveTransit"))
              traceDecision({ subsystem: "transport", rule: "adaptive-shadow",
                original: decision.mode, result: plan.strategy + ":" + plan.evidence,
                resource: rtype, traceId }, true);
            /* #487: opt-in evidence, no raw URL added to the planner trace;
               traceId joins the existing network log for this request. */
            traceDecision({ subsystem: "transport", rule: "adaptive-picker", original: dec.mode,
              result: plan.strategy + ":" + plan.evidence, resource: rtype, traceId });
            const chNative = isCdnCgiUrl(target);
            transitRecord(traceId, target, dec);
            /* #95: a decision that leaves the native path is an
               explainable event on the always-on diag stream (the
               fallback ring + netLog row stay the per-request record;
               native is the default and stays row-only). */
            if (dec.mode === "RewriteFallback")
              DIAG.stage(traceId, "TRANSPORT_FALLBACK", { url: target, message: dec.reason + (dec.ruleId ? " (policy " + dec.ruleId + ")" : "") });
            /* Bug-scout fix: cache-hit navigations used to skip the
               webNavigation lifecycle entirely. */
            if (
              e.request.mode === "navigate" &&
              (hit.headers.get("content-type") ?? "").includes("text/html")
            ) {
              WEBNAV.committed(target);
              HISTORY.noteVisit(target);
            }
            netLogPush({
              method: e.request.method, traceId,
              path: internalUrl,
              dest: target,
              status: hit.status,
              rtype: classifyRtype(dest, hit.headers.get("content-type") ?? ""),
              ms: Date.now() - t0,
              bytes: Number(hit.headers.get("content-length") ?? -1),
              verdict: "cache",
              rewritten:
                hit.status === 200 && DOC_DESTS.has(dest) && isHtml(hit)
                  ? "html"
                  : hit.status === 200 && isCss(hit)
                    ? "css"
                    : hit.status === 200 && isJs(hit, dest) && (dest === "script" || dest === "")
                      ? "js"
                      : undefined,
              transport: dec.mode,
              fallbackReason: reasonOf(dec),
              detail: mkDetail(hit),
            });
            WEBREQ.completed({ ...wrDetails, statusCode: hit.status });
            /* Range replies (206/416) own their header surgery (slice
               length, content-range): serve them untouched. */
            /* Defensive: the store gate only admits 200s, so a cached
               304 should be impossible - if one ever surfaces (legacy
               entries), serve it through the same marked-200
               conversion instead of hanging the page. */
            if (hit.status === 304) return surfaceNotModified(hit.headers);
            if (hit.status !== 200) {
              /* #338: served without internal bookkeeping headers. */
              const kept = stripInternalHeaders(hit.headers);
              return hit.body
                ? new Response(hit.body, { status: hit.status, headers: kept })
                : new Response(null, { status: hit.status, headers: kept });
            }
            /* #158/#159 same honesty as the fresh path: a script or
               worker destination cached with an HTML or CSS body (the
               SPA catch-all class) serves the JS-typed comment, never
               the document rewrite a script destination cannot use. */
            const hitCt = hit.headers.get("content-type") ?? "";
            if (needsScriptBodyMask(dest, e.request.destination, hitCt)) {
              recordMaskedScript(target, e.request.referrer, target);
              return maskedScriptResponse(hit.status, hitCt);
            }
            /* Legacy entries predate the content-encoding strip and
               carry a stale upstream encoding over a decoded body:
               fetch() consumers would decode plaintext a second time.
               The served view is always identity. */
            const hitHeaders = stripInternalHeaders(hit.headers);
            hitHeaders.delete("content-encoding");
            hitHeaders.delete("content-length");
            /* A stored document/stylesheet is the raw upstream body: a
               cache hit must flow through the same streaming rewriter
               as a fresh response, or every second visit serves an
               unrewritten page (links escape the engine, no __ZL
               bootstrap, no cookie/storage virtualization). */
            /* #414: HTML MIME alone does not make a document; the
               live-path twin below gates the same way. */
            /* dec.mode === "RewriteFallback" keeps the gate in lockstep with the
               planner: a challenge-flagged (cf-mitigated) or /cdn-cgi/ document
               decided native above serves verbatim here too. */
            if (DOC_DESTS.has(dest) && isHtml(hit) && hit.body && !chNative && dec.mode === "RewriteFallback") {
              const chRules = await siteRules();
              const chRule = ruleFor(chRules, target);
              const csInject = csInjectUrls(target, e.request, e.request.referrer);
              /* #551: cosmetic styles for the cached document, gated
                 exactly like the fresh path below (toggle, per-site
                 override, captcha allowlist, loaded engine). */
              const cosmeticStyle = await ghosteryCosmeticsForDocument(engineRules, target, dest, traceId);
              const hitCt = hit.headers.get("content-type") ?? "text/html";
              /* Issue B: the served copy is re-encoded UTF-8. */
              hitHeaders.set("content-type", utf8ContentType(hitCt));
              return new Response(
                rewriteStream(hit.body, cacheRewriteBase(hit, target), chRule, csInject, hitCt, () => {
                  if (e.request.mode === "navigate") WEBNAV.completed(target);
                }, true, docSri, docMap,
                /* #532: the cache-hit rewrite folds the same first
                   base; the message rides the served stream. */
                /* #529: join the rewriter's aggregated decisions
                   to the request trace. */
                (vb) => pushVbase(e.clientId ?? "", e.resultingClientId ?? "", vb), traceId,
                cosmeticStyle,
                /* #714 gsign-b8: the sentinel document's parent
                   virtual path rides the init splice (undefined for
                   every other document). */
                bscframeDoc(target) ? await sentinelAncPath(e) : undefined,
                /* #819: speculative subresource prefetch off the cached
                   document stream. */
                (items) => prefetchSinkFor(e, initiator).push(items)),
                { status: hit.status, headers: hitHeaders },
              );
            }
            if (isCss(hit) && hit.body && !chNative) {
              const hitCt = hit.headers.get("content-type") ?? "text/css";
              /* #531 SRI: a cached stylesheet with a live expectation
                 verifies over its raw upstream bytes before rewrite. */
              const cssExp =
                e.request.destination === "style" ? sriExpectation(SRI, e.clientId, target) : undefined;
              if (cssExp) {
                const cssBytes = await hit.arrayBuffer();
                const cssVerdict = await sriVerifyBytes(
                  cssBytes, cssExp, cssBytes.byteLength > SRI_VERIFY_BYTE_CAP,
                );
                hitHeaders.set("x-zl-sri", cssVerdict);
                if (cssVerdict === "blocked") {
                  DIAG.emit({
                    category: "BLOCKED",
                    severity: "warning",
                    message: "subresource integrity check failed for cached stylesheet",
                    url: target,
                  });
                  return sriBlockedResponse("style", hit.status);
                }
                hitHeaders.set("content-type", utf8ContentType(hitCt));
                return new Response(
                  cssRewriteStream(
                    new Response(cssBytes).body!, cacheRewriteBase(hit, target), hitCt,
                  ),
                  { status: hit.status, headers: hitHeaders },
                );
              }
              hitHeaders.set("content-type", utf8ContentType(hitCt));
              return new Response(cssRewriteStream(hit.body, cacheRewriteBase(hit, target), hitCt), {
                status: hit.status,
                headers: hitHeaders,
              });
            }
            /* #134: a cached JS body must serve through the same
               specifier + literal passes a fresh response takes. Entries
               stored by older dists (before the JS transform covered
               script destinations) hold raw upstream bodies: a
               module-relative import() in such a copy resolved against
               the engine route, and the escaped-path recovery answered
               the wrong destination (play2048's lazy chunk, github.com's
               CSS chunk). Both passes are idempotent on composed copies
               - engine routes pass through untouched - so an
               already-transformed entry only pays the scan. The repaired
               copy is written back only when a pass changed the body: a
               stale raw entry heals once instead of rescanning on every
               hit. Worker destinations keep the raw serve: their cached
               copies are composed (prelude + folded specifiers) by the
               fresh path, and re-running a text pass over prepended
               engine code is not idempotent by construction. */
            if (
              isJs(hit, e.request.destination) &&
              (e.request.destination === "script" || e.request.destination === "") &&
              hit.body &&
              !chNative
            ) {
              const jsCt = hit.headers.get("content-type") ?? "";
              /* #531 SRI: a cached script with a live expectation
                 verifies over its raw upstream bytes; the specifier
                 pass then works from the same buffer. */
              const jsExp =
                e.request.destination === "script"
                  ? sriExpectation(SRI, e.clientId, target)
                  : undefined;
              const hitBuf = await hit.arrayBuffer();
              if (jsExp) {
                /* Cached script entries hold TRANSFORMED copies (the
                   fresh path stores its own composed body), so a
                   mismatch here is ambiguous: tampered storage vs a
                   legitimately rewritten body. Verification already
                   ran over the raw upstream bytes when the entry was
                   fresh; the cache serve records, never blocks. */
                const jsVerdict = await sriVerifyBytes(
                  hitBuf, jsExp, hitBuf.byteLength > SRI_VERIFY_BYTE_CAP,
                );
                hitHeaders.set(
                  "x-zl-sri",
                  jsVerdict === "verified" ? "verified" : "skipped:cache-transformed-body",
                );
              }
              /* #554: resolve bare specifiers through the owning page recorded
                 import map (referrer recovery; same key space as docMap).
                 The importing module for the worker body's top-level imports
                 is the worker script itself, so scopes match against the
                 page-space worker URL the cache entry serves from. The
                 referrer names the creating document's ENGINE route; the
                 registry lives in page space, so decode the route first
                 (an empty tail resolves the page's own URL). */
              const refPage = e.request.referrer
                ? referrerDest(e.request.referrer, "")
                : null;
              const wrPk = refPage ? pageKeyOf(refPage, self.location.origin) : null;
              const wrImportBase = cacheRewriteBase(hit, target);
              const wrBare = wrPk
                ? (spec: string) => resolveBareImportFor(MAPS, wrPk, wrImportBase, spec)
                : undefined;
              const raw0 = decodeBody(hitBuf, jsCt);
              let src = rewriteModuleWorkerImports(
                currentPrefix(),
                cacheRewriteBase(hit, target),
                self.location.origin,
                raw0,
                wrBare,
              );
              /* #449: origin-pinning skip telemetry for the cached
                 copy (the fresh path's twin). */
              /* #618: the fresh path's twin relaxation. */
              /* #451: a reCAPTCHA widget release script relaxes the
                 skip by its own URL (the sorry-wall press class). */
              const pinRelaxed = originPinningRelaxed(initiator) || recaptchaReleaseScript(target);
              let pinnedScript = false;
              if (!pinRelaxed) {
                try {
                  pinnedScript = await scriptPinsOrigins(src);
                } catch {
                  pinnedScript = false;
                }
              }
              if (pinnedScript) {
                netLogAnnotateRewrite(traceId, "js-pinned");
                DIAG.stage(traceId, "PINNED_SCRIPT", { url: target, message: "literal pass skipped: anchored origin-pinning regex (#449)" });
              } else if (pinRelaxed) {
                netLogAnnotateRewrite(traceId, "js-pin-relaxed");
              }
              /* #487 phase 4: the fresh path's twin recovery gate. */
              const afterSpecifiers = src;
              let literalOut: string | null = src;
              /* #724: a siteconfig literal-rewrite "off" rule for the
                 target host skips the literal pass on this seam too
                 (the fresh path's twin): integrity-checked DATA
                 literals serve verbatim; the specifier pass above and
                 every runtime seam stay. */
              const hitRule = ruleFor(await siteRules(), target);
              if (hitRule.literalRewrite === "off") {
                netLogAnnotateRewrite(traceId, "js-site-literal-off");
                DIAG.stage(traceId, "SITE_LITERAL_OFF", { url: target, message: "literal pass skipped: siteconfig literal-rewrite \"off\" (#724)" });
                literalOut = src;
              } else if (adaptiveTransitEnabled() && literalPassDemotion(target)) {
                netLogAnnotateRewrite(traceId, "js-adaptive-recovery");
                DIAG.stage(traceId, "ADAPTIVE_RECOVERY", { url: target, message: "cache-hit literal pass skipped: corroborated body-pass failures (#487 phase 4)" });
                noteDemotionServed(target);
                literalOut = null;
              } else {
                try {
                  /* #714 gsign-b11: the fresh path's twin of the frame
                     arm (the owning client's subframe context stamp). */
                  src = await rewriteJsBody(src, cacheRewriteBase(hit, target), initiator, recaptchaReleaseScript(target), !!contextOf(VCTX, e.clientId)?.subframe);
                  literalOut = src;
                } catch (err) {
                  /* A wasm load failure must not break the hit: the
                     specifier output still serves (the fresh path's
                     rule). */
                  literalOut = null;
                  recordBodyPassFailure(target, traceId);
                  DIAG.emit({
                    category: "REWRITE",
                    severity: "error",
                    message: "cache-hit script body pass failed",
                    technicalReason: String(err),
                    url: target,
                  });
                }
              }
              const jsOutcome = planJsServeOutcome(raw0, afterSpecifiers, literalOut);
              recordJsServeOutcome(target, jsOutcome);
              if (jsOutcome.provenUnchanged) netLogAnnotateRewrite(traceId, "js-proven-unchanged");
              else if (jsOutcome.literalChanged) netLogAnnotateRewrite(traceId, "js-literal-rewritten");
              else if (jsOutcome.specifierChanged) netLogAnnotateRewrite(traceId, "js-specifier-rewritten");
              hitHeaders.set("content-type", utf8ContentType(jsCt));
              const out = new Response(src, { status: hit.status, headers: hitHeaders });
              if (src !== raw0) void pageCacheStore(e.request, out.clone(), false, undefined, cookieClientId);
              return out;
            }
            return new Response(hit.body, { status: hit.status, headers: hitHeaders });
          }
        }
        const rules = await siteRules();
        const rule = ruleFor(rules, target);
        const plugins = rule.plugins;
        /* #95: track where the upstream lifecycle currently is, so a
           failure names the stage it broke at instead of one generic
           label (the hop chain, response surgery and every rewrite
           branch shared a single REWRITE_FAILED stage before). */
        let curStage: DiagStage = "UPSTREAM_REQUEST";
        try {
          DIAG.stage(traceId, "UPSTREAM_REQUEST", { url: target });
          const fwd = forwardedHeaders(e.request, target, initiator, mainSurfaceNav);
          /* #521: DNR request-header operations run before the
             webRequest listeners see the set, Chrome's documented
             ordering (webRequest observes DNR-modified headers). */
          DNR.applyRequestHeaders({ ...wrDetails, initiator }, fwd);
          /* webRequest.onBeforeSendHeaders: blocking listeners may
             replace the outgoing header set (validated pairs only). */
          const replaced = WEBREQ.beforeSendHeaders(wrDetails, fwd);
          const sendHeaders = replaced ?? fwd;
          /* #194: headers minted by rules, interception or plugins are
             scoped to the target they were computed for; a
             cross-origin redirect hop drops them (see
             stripCrossOriginHopHeaders below). */
          const prePlugin = new Set(sendHeaders.keys());
          await applyOnRequest(plugins, target, sendHeaders);
          const injectedKeys = new Set(Object.keys(extraHeaders));
          for (const k of sendHeaders.keys()) if (!prePlugin.has(k)) injectedKeys.add(k);
          for (const [k, v] of Object.entries(extraHeaders)) sendHeaders.set(k, v);
          /* Per-site rules (zl:rules): the UA override lands on the
             outgoing header set the SW itself builds for the wisp
             transport (user-agent is a forbidden header for a browser
             fetch, but this request is engine-built). An active
             fingerprint profile still wins: the wire surface must match
             the spoofed document surface (1.8 Telluride). */
          let identityProfile = getFpProfile();
          if (!identityProfile) identityProfile = (await siteProfileFor(target))?.p ?? null;
          if (identityProfile) {
            sendHeaders.set("accept-language", acceptLanguageValue(identityProfile.languages));
            if (identityProfile.matchUserAgent !== false) sendHeaders.set("user-agent", identityProfile.userAgent);
          } else {
            const ruleUa = siteUaFor(target);
            if (ruleUa) sendHeaders.set("user-agent", ruleUa);
          }
          /* #429/#437: opting out keeps native UA/Client Hints. Otherwise
             every hint follows the final profile/rule identity. */
          const wireUa = sendHeaders.get("user-agent") ?? "";
          // An unchanged native identity keeps every hint native, so the
          // low- and high-entropy brand lists can never disagree.
          const nativeIdentity = !identityProfile && wireUa === (e.request.headers.get("user-agent") ?? "");
          if (identityProfile?.matchUserAgent !== false) {
            applyChUa(sendHeaders, wireUa, nativeIdentity);
          }
          /* #714 suspect H: the browser only attaches high-entropy client
             hints to origins it saw Accept-CH on, and the engine origin is
             fresh - so the page's request to the SW carries the low-entropy
             trio and the wire request inherited that gap. For upstream
             origins that opted in via Accept-CH, synthesize the requested
             sec-ch-ua* hints here: physical userAgentData when the wire
             identity is native, derived from the wire UA otherwise. */
          await applyAcceptedChUa(sendHeaders, target, wireUa, nativeIdentity);
          /* #714 suspect F: the Glif flow header the lite-variant page
             never mints (see origin.ts); wire-verified to move MI613e
             past the [13] generic refusal. */
          applyGlifFlowHeader(sendHeaders, target);
          /* 2.2 Arsenide: initiator context for the opt-in SameSite
             policy. Issue #33: the initiator comes from the client's own
             virtual context first (a SW-assigned key, not a page-supplied
             string); the referrer decode is the compat fallback.
             Navigations are top-level for lax purposes. */
          const initCtx =
            contextOf(VCTX, e.clientId) ?? (await rehydrateClientContext(e.clientId));
          const reqCtx: CookieRequestContext = {
            /* #267: the jar profile follows the requesting client. */
            clientId: cookieClientId,
            /* Issue #34: a foreign-origin request's initiator is the
               requesting page itself; the same-origin referrer fallback
               (path resolved against the page home) must not be applied
               to a foreign path - the page home suffices. */
            initiator:
              initCtx?.currentUrl ??
              (e.request.referrer
                ? referrerDest(e.request.referrer, foreign ? "/" : url.pathname + url.search) ?? undefined
                : undefined),
            /* Issue D: a top-level navigation is mode "navigate"
               (destination "document"); the header alone was false on
               browsers that omit Fetch Metadata, which dropped Lax
               cookies from cross-site logins under sameSite approx.
               6265bis: Lax attaches only on top-level SAFE-method
               navigations, so a cross-site form POST must not carry
               Lax cookies (the Lax+POST grace is gone in browsers). */
            navigation:
              (e.request.mode === "navigate" || dest === "document") &&
              (e.request.method === "GET" || e.request.method === "HEAD"),
          };
          /* Issue #276: Request.credentials governs the virtual jar.
             omit sends and stores nothing; include is unconditional;
             same-origin admits only when the jar target shares origin
             with the initiator (engine-initiated requests have no
             initiator and stay admitted). */
          const creds = e.request.credentials;
          const credsEligible = (destUrl: string): boolean => {
            if (creds === "include") return true;
            if (creds === "omit") return false;
            if (!reqCtx.initiator) return true;
            try {
              return new URL(destUrl).origin === new URL(reqCtx.initiator).origin;
            } catch {
              return true;
            }
          };
          /* 1.4 Boride: the jar is the authoritative Cookie source for
             engine-initiated requests, written last so rules and
             interception cannot smuggle another origin's cookies. */
          const jarCookie = credsEligible(target) ? cookieHeaderFor(target, reqCtx) : "";
          if (jarCookie) sendHeaders.set("cookie", jarCookie);
          else sendHeaders.delete("cookie");
          /* 2.2 Arsenide: the transport fetch adapter ignores the redirect
             option and surfaces 3xx responses, so hops followed inside
             the transport never reached the jar and dropped their
             Set-Cookie. The SW now follows the hop chain itself and
             captures Set-Cookie on every hop. 303 (and POST on 301/302)
             continues as GET per the fetch spec; 307/308 replay the
             method AND the body, which replayableInit buffers once
             (cap zl:config replayCapMb, default 32 MiB); a cross-origin
             hop drops Authorization
             per spec. With the OPFS replay spool unavailable (storage
             refused, or the deployment opted out via zl:config
             spoolUploads false) an announced body over the cap streams
             one-shot and surfaces with a mapped Location (#556). */
          let hopUrl = target;
          let hopMethod = e.request.method;
          /* #634: a rewritten token body replaces the stream body; the
             stale content-length the page announced no longer matches,
             and the transport derives the length from the body it is
             handed. */
          let hopBody: BodyInit | undefined | null = ["GET", "HEAD"].includes(e.request.method)
            ? undefined
            : tokenBodyOverride !== undefined
              ? tokenBodyOverride
              : cfxBodyOverride !== undefined
                ? cfxBodyOverride
                : telBodyOverride !== undefined
                  ? telBodyOverride
                  : e.request.body;
          if (tokenBodyOverride !== undefined || cfxBodyOverride !== undefined || telBodyOverride !== undefined)
            sendHeaders.delete("content-length");
          /* #556 relay follow-up: when the body spooled, the File IS
             the chain body and the spool file must outlive the loop
             (307/308 replay it on every hop). Every chain exit below
             releases it; a failed release only leaks a file the
             ten-minute orphan sweep reclaims. */
          let hopSpool: SpoolHandle | null = null;
          const releaseHopSpool = (): void => {
            const s = hopSpool;
            if (!s) return;
            hopSpool = null;
            e.waitUntil(s.release().catch(() => {}));
          };
          /* 2026-10-14 report: buffer a stream body ONCE before the hop
             loop so 307/308 (and every other body-carrying hop) can
             replay it; the only one-shot case left is an announced
             Content-Length over the cap, which replayableInit streams
             untouched and the loop surfaces per spec. */
          if (hopBody != null) {
            const buffered = await replayableInit(
              { method: hopMethod, headers: sendHeaders, body: hopBody, signal: e.request.signal },
              /* #556: the OPFS spool turns an over-cap streamed body
                 into a replayable File so the hop chain follows
                 307/308 (and body-preserving 301/302 on non-POST
                 methods) instead of surfacing the redirect to the
                 page. Default-on since the #556 follow-up; the
                 spoolUploads:false opt-out keeps upload bytes out of
                 persistent storage and restores the surfaced
                 one-shot. */
              { hopReplay: true, spoolAuthorized: spoolUploadsEnabled(), traceId },
            );
            hopBody = buffered.body ?? null;
            if (buffered.spool) {
              /* #556 relay follow-up: the spooled File IS the chain
                 body. The relay port carries it to the embedder by
                 structured clone, and every wisp dispatch materializes
                 its own bounded copy (transport-body.ts), so the chain
                 pays no eager full-body copy up front and the honest
                 over-bound failure fires at the dispatch, not the
                 chain entry. */
              hopBody = buffered.spool.file;
              hopSpool = buffered.spool;
            }
          }
          /* Debugger wave slice 3 (#717): with capture armed, snapshot
             the first 16KB of the body actually handed upstream -
             post-surgery, the same bytes the wire carries. A one-shot
             ReadableStream (over-cap upload without a spool) is
             skipped on purpose: reading it would consume the dispatch
             body. Redaction happens at netLogPush. */
          if (hopBody != null && bodyCaptureEnabled()) {
            try {
              const cap = 16384;
              if (typeof hopBody === "string") bodyShot = hopBody.slice(0, cap);
              else if (hopBody instanceof ArrayBuffer)
                bodyShot = new TextDecoder("utf-8", { fatal: false }).decode(new Uint8Array(hopBody).subarray(0, cap));
              else if (ArrayBuffer.isView(hopBody))
                bodyShot = new TextDecoder("utf-8", { fatal: false }).decode(
                  new Uint8Array(hopBody.buffer, hopBody.byteOffset, Math.min(hopBody.byteLength, cap)),
                );
              else if (hopBody instanceof URLSearchParams) bodyShot = hopBody.toString().slice(0, cap);
              else if (typeof (hopBody as Blob).slice === "function")
                bodyShot = new TextDecoder("utf-8", { fatal: false }).decode(
                  new Uint8Array(await (hopBody as Blob).slice(0, cap).arrayBuffer()),
                );
            } catch {
              bodyShot = undefined;
            }
          }
          /* The navigation TTFB deadline must abort the upstream fetch,
             not only reject this promise: the request otherwise runs
             on past the user-visible failure holding a transport
             stream (2026-10-14 report). Non-navigations keep the
             request signal as-is. */
          const navAbort = reqCtx.navigation ? new AbortController() : null;
          const reqSignal = e.request.signal;
          if (navAbort && reqSignal) {
            if (reqSignal.aborted) navAbort.abort(reqSignal.reason);
            else reqSignal.addEventListener("abort", () => navAbort!.abort(reqSignal!.reason), { once: true });
          }
          const hopSignal = navAbort ? navAbort.signal : reqSignal;
          /* #521: webRequest.onSendHeaders - observation-only delivery
             of the FINAL outgoing header set (rules, DNR, blocking
             listeners, identity profile and jar all applied), fired
             once per request before the initial upstream fetch;
             redirect hops are reported by onBeforeRedirect instead. */
          WEBREQ.sendHeaders(wrDetails, sendHeaders);
          /* #713: the same final set the hook just observed - snapshot
             it for the netlog detail, and stamp the dispatch moment. */
          wireShot = flatRed(sendHeaders);
          tSend = Date.now();
          let resp: Response;
          try {
            resp = await withDeadline(
              upstreamFetch(hopUrl, { method: hopMethod, headers: sendHeaders, body: hopBody, signal: hopSignal }, policy, rtype, traceId),
              reqCtx.navigation ? NAV_TTFB_DEADLINE_MS : 0,
              "navigation upstream timeout: no first byte within " + NAV_TTFB_DEADLINE_MS + "ms",
              navAbort ?? undefined,
            );
          } catch (err) {
            /* #556 relay follow-up: the chain ended before any hop
               could replay; free the spool file and its live budget
               now instead of stranding them on the orphan sweep. */
            releaseHopSpool();
            throw err;
          }
          /* #714: remember this origin's Accept-CH opt-in so the wire
             seam can synthesize the requested high-entropy hints on
             later requests (the browser only sends them to origins it
             has seen the opt-in from; the engine origin is fresh). */
          noteUpstreamAcceptCh(hopUrl, resp.headers);
          /* #722: only real redirect statuses are followed (301/302/
             303/307/308); a 300/304/305 with a Location is surfaced
             as-is, not chased. */
          for (let hops = 0; REDIRECT_STATUSES.has(resp.status) && hops < MAX_REDIRECT_HOPS; hops++) {
            /* Capture this hop's Set-Cookie against the URL it came from.
               #35: any admission also pushes the jar view to the
               requesting client's docCookie port (see the main capture
               below). */
            const hopAdmitted = credsEligible(hopUrl) ? applySetCookie(hopUrl, jarHeaders(resp), cookieClientId) : [];
            if (hopAdmitted.some((r) => r.stored || r.deleted)) {
              void pushDocCookieView(e.clientId);
              /* #254: keep the jar write alive past this fetch event. */
              e.waitUntil(flushJarPersist());
            }
            const loc = resp.headers.get("location");
            if (!loc) break; /* 3xx without Location: surface as-is */
            let next: string;
            try {
              next = new URL(loc, hopUrl).href;
            } catch {
              break; /* unresolvable Location: surface the 3xx as-is */
            }
            /* #53: the engine-side hop chain bypasses the fetch
               choke point, so each hop upgrades here too. */
            next = destUpgraded(next);
            /* Fetch spec: 307/308 replay the body but a cross-origin
               hop drops Authorization - the credential is never
               forwarded to a second origin. #194: the Referer and the
               headers injected for the previous host do not follow
               the request to a second origin either. */
            if (new URL(next).origin !== new URL(hopUrl).origin) {
              sendHeaders.delete("authorization");
              stripCrossOriginHopHeaders(sendHeaders, injectedKeys);
            }
            const stillStream = hopBody != null && typeof (hopBody as ReadableStream).getReader === "function";
            if (resp.status === 307 || resp.status === 308) {
              if (stillStream) break; /* announced over the cap: one-shot stream */
            } else if (resp.status === 303 ? hopMethod !== "HEAD" : hopMethod === "POST") {
              /* #722: 303 switches to GET except HEAD, which the
                 fetch spec keeps; 301/302 switch only POST. The
                 method rewrite drops the body, and the direct
                 browser oracle drops its content-type with it (the
                 #92 redirect check pins this against the direct
                 model): the re-issued GET carries no content-type. */
              hopMethod = "GET";
              hopBody = undefined;
              sendHeaders.delete("content-type");
            } else if (stillStream) {
              break; /* announced over the cap: one-shot stream */
            }
            /* The jar is per-origin: cookies for the hop target, not the
               original one. */
            const hopCookie = credsEligible(next) ? cookieHeaderFor(next, reqCtx) : "";
            if (hopCookie) sendHeaders.set("cookie", hopCookie);
            else sendHeaders.delete("cookie");
            DIAG.stage(traceId, "REDIRECT_HOP", { url: hopUrl, message: "hop -> " + next });
            const redirectFrom = hopUrl;
            hopUrl = next;
            lastHopUrl = next;
            /* #201: the hop's body is never read; cancel it so the
               upstream reader and the vendored transport stop
               buffering a response nobody will consume. */
            if (resp.body) void Promise.resolve(resp.body.cancel()).catch(() => {});
            /* #186: the gates that admitted the original target run
               for every hop too - the engine-side chain must not
               smuggle a rules-blocked, webRequest-cancelled,
               intercepted or disabled host past the checks the first
               URL already passed. */
            const hopRule = applyRules(engineRules, hopUrl, rtype, initiator, e.request.destination);
            /* The reason names the gate that fired (netLog carries it). */
            let hopBlockReason: "BLOCKED_RULES" | "BLOCKED_INTERCEPT" | "BLOCKED_WEBREQUEST" | null = null;
            const hopDisabled = siteDisabled(hopUrl);
            if (hopDisabled) hopBlockReason = "BLOCKED_RULES";
            else if (hopRule.action === "block") hopBlockReason = "BLOCKED_RULES";
            else if (WEBREQ.beforeRequest({ ...wrDetails, url: hopUrl })) hopBlockReason = "BLOCKED_WEBREQUEST";
            else if (runRequestInterception(kinds, { url: hopRule.url ?? hopUrl, method: hopMethod, rtype, headers: flatReq }).block) hopBlockReason = "BLOCKED_INTERCEPT";
            if (hopBlockReason) {
              const ghosteryResponse =
                hopBlockReason === "BLOCKED_RULES" && !hopDisabled && hopRule.ghosteryRedirect
                  ? ghosteryRedirectResponse(hopRule.ghosteryRedirect, e.request.credentials, hopMethod)
                  : null;
              DIAG.emit({
                category: "BLOCKED",
                cause: "blocked",
                severity: "info",
                stage: "REDIRECT_HOP",
                message: ghosteryResponse
                  ? "redirect hop fulfilled by Ghostery redirect (" + (hopRule.matched ?? "") + ")"
                  : "redirect hop blocked by request gates",
                url: hopUrl,
                traceId,
                requestId: traceId,
              });
              const hopDecision: TransitDecision = { mode: "Blocked", reason: hopBlockReason };
              netLogPush({
                method: e.request.method,
                traceId,
                path: internalUrl,
                dest: hopUrl,
                status: ghosteryResponse ? 200 : 403,
                rtype,
                ms: Date.now() - t0,
                bytes: -1,
                verdict: ghosteryResponse ? "redirect:ghostery" : "blocked",
                transport: ghosteryResponse ? "engine" : hopDecision.mode,
                fallbackReason: ghosteryResponse ? undefined : reasonOf(hopDecision),
                detail: mkDetail(ghosteryResponse ?? undefined),
              });
              if (ghosteryResponse) {
                WEBREQ.completed({ ...wrDetails, url: hopUrl, statusCode: 200 });
                if (e.request.mode === "navigate") WEBNAV.completed(hopUrl);
                /* #556 relay follow-up: the chain ends here; the
                   spooled hop body is dead weight. */
                releaseHopSpool();
                return ghosteryResponse;
              }
              releaseHopSpool();
              return navOutcome(e, url, 403, "blocked", "zeolite: redirect hop blocked");
            }
            /* #186: per-host rule headers apply to the hop target and
               carry its host scope into any further hop. */
            if (hopRule.headers) {
              for (const [k, v] of Object.entries(hopRule.headers)) {
                sendHeaders.set(k, v);
                injectedKeys.add(k);
              }
            }
            /* #477-class wedge guard: the vendored wrapper tears a
               completed request down through a DEFERRED wasm-side
               removal (a 1ms timer in the artifact's request
               lifecycle), and this loop issues the next hop in the
               same task, inside that cleanup window. When the hop
               rides the same curl session while the previous handle
               is being removed, the new transfer's response can be
               consumed on the wire yet dispatch to no JS callback:
               the fetch wedges forever with no error (reproduced on
               pristine parent engine sources; load-timing dependent,
               and it only bites the immediate-replay hop shape).
               Yield past the deferred removal before issuing the
               hop; the 10ms bound is invisible next to a redirect
               round trip. */
            await new Promise((r) => setTimeout(r, 10));
            /* #521: webRequest.onBeforeRedirect - this hop passed every
               gate (rules, webRequest, interception, disabled hosts)
               and is about to be followed: url is the hop that
               returned the 3xx, redirectUrl the URL it redirects to,
               statusCode the 3xx itself, and the 3xx response's
               headers ride along for listeners whose extraInfoSpec
               opts into responseHeaders (#521 slice 2). The loop's
               break paths (one-shot stream bodies, missing or
               unresolvable Location) surface the 3xx without a
               followed hop and never reach this event. */
            WEBREQ.beforeRedirect({ ...wrDetails, url: redirectFrom }, next, resp.status, resp.headers);
            /* #514: a re-issue hop that fails upstream becomes a
               bounded, attributable diagnostic - the CI torture probe's
               "zeolite: upstream fetch failed" class used to reach the
               probe with no hop context at all. The message names the
               hop index and the status that redirected here, never a
               body and never a URL (DIAG redacts the technical reason
               on entry; the failed hop URL lives in the netlog row the
               outer catch already records). One event per failed hop,
               bounded by the 10-hop cap. */
            const reIssueHop = hops + 1;
            const redirectedBy = resp.status;
            try {
              resp = await withDeadline(
                upstreamFetch(hopUrl, { method: hopMethod, headers: sendHeaders, body: hopBody, signal: hopSignal }, policy, rtype, traceId),
                reqCtx.navigation ? NAV_TTFB_DEADLINE_MS : 0,
                "navigation upstream timeout: no first byte within " + NAV_TTFB_DEADLINE_MS + "ms",
                navAbort ?? undefined,
              );
            } catch (err) {
              DIAG.emit({
                category: "UPSTREAM",
                cause: "upstream",
                severity: "warning",
                stage: "REDIRECT_HOP",
                traceId,
                requestId: traceId,
                message: "redirect re-issue hop " + reIssueHop + " failed upstream (redirected by " + redirectedBy + ")",
                technicalReason: String(err),
              });
              /* #556 relay follow-up: no later hop can replay the
                 spooled body; release before the honest failure. */
              releaseHopSpool();
              throw err;
            }
            /* #714: the re-issued hop's response can carry the Accept-CH
               opt-in too (a 3xx hop may be the one that set it). */
            noteUpstreamAcceptCh(hopUrl, resp.headers);
          }
          /* #140/#200: every response settles - an idle-stalled upstream
             body errors instead of pending forever. The TTFB deadline
             covers headers only, so a navigation that stalls after its
             first body byte gets the same IDLE bound: a document that
             keeps sending bytes stays alive, one that stalls errors
             into the honest failure path. */
          /* #556 relay follow-up: the hop loop is over, so no
             upstreamFetch can replay the spooled body again; the
             fetch event settles only after the response stream
             reaches the page, and the request body was fully
             consumed by the last dispatch, so releasing here never
             races a live hop. */
          releaseHopSpool();
          resp = withBodyStallDeadline(resp, BODY_STALL_DEADLINE_MS, traceId, target);
          curStage = "UPSTREAM_RESPONSE";
          /* 2026-11-30 burst-cut lane (boundedBodyWithMidbodyRetry):
             refetches the resolved final hop with the jar-built headers.
             The #134 recovery below can still reassign hopUrl; the
             closure reads the live variable at retry time, so a
             recovered asset retries against its recovered URL. */
          const refetchFinalHop = (): Promise<Response> =>
            upstreamFetch(hopUrl, { method: hopMethod, headers: sendHeaders, body: hopBody, signal: hopSignal }, policy, rtype, traceId);
          /* #134: runtime-built module asset names (React chunks mint
             <hash>.module.css at runtime) resolve against the page
             origin and 404 there; the real assets sit on CDN bases
             the page itself already loaded script/style from. Record
             those bases on successful cross-origin script/style loads,
             then retry a failed flat-named asset (script, style, or a runtime-built binary) against them. */
          if (resp.status === 200 && (dest === "script" || dest === "style") && initiator)
            recordAssetBase(initiator, target);
          /* #296: flag-surgery chunk paths (/httpd=1/exm=.../cb=.../m=...) come
             from page JS mangling its own opaque script token; record the full
             real URL of every successfully served JS script load (same-origin
             included) so the miss can be retried against those bases. */
          if (
            resp.status === 200 &&
            dest === "script" &&
            initiator &&
            /javascript|ecmascript/i.test(resp.headers.get("content-type") ?? "")
          )
            recordScriptUrl(initiator, hopUrl !== target ? hopUrl : target);
          if (resp.status >= 400 && isRecoverableAssetDest(dest)) {
            /* #296 first: a flag-shaped script miss is the src-surgery class,
             whose recovery owns the flag path shape; the flat-asset gate would
             reject it and log a miss without ever trying the script bases. */
            let flagPath = false;
            if (dest === "script") {
              try {
                flagPath = isFlagSurgeryPath(new URL(target).pathname);
              } catch {
                flagPath = false;
              }
            }
            let rec = flagPath
              ? await recoverFlagSurgeryScript(initiator ?? "", target, e.request.headers, recoveryUpstream(policy, rtype, traceId), traceId)
              : null;
            if (rec) {
              DIAG.emit({
                traceId,
                requestId: traceId,
                category: "REWRITE",
                severity: "info",
                stage: "UPSTREAM_RESPONSE",
                message: "flag-surgery script path recovered against an observed script base (#296)",
                url: target,
              });
            } else if (!flagPath) {
              rec = await recoverFlatAsset(initiator ?? "", target, dest, e.request.headers,
                recoveryUpstream(policy, rtype, traceId));
            }
            if (rec) {
              DIAG.emit({
                traceId,
                requestId: traceId,
                category: "REWRITE",
                severity: "info",
                stage: "UPSTREAM_RESPONSE",
                message: "module asset recovered against an observed base (#134/#296)",
                url: target,
              });
              hopUrl = rec.url;
              resp = rec.resp;
            } else if (!flagPath && assetBaseCount(initiator ?? "") > 0) {
              /* #143: retain the generic flat-asset gate and diagnostics
                 for ordinary asset names. Google flag paths have their own
                 narrower recovery class and should not be double-reported. */
              let shapeOk = false;
              try {
                shapeOk = isRecoverableAssetPath(new URL(target).pathname);
              } catch {
                shapeOk = false;
              }
              DIAG.emit({
                traceId,
                requestId: traceId,
                category: "REWRITE",
                severity: shapeOk ? "warning" : "info",
                stage: "UPSTREAM_RESPONSE",
                message:
                  (shapeOk ? "flat asset recovery miss: " : "flat asset recovery skipped: ") +
                  (shapeOk
                    ? "every observed base answered badly"
                    : "path shape rejected by the gate") +
                  " (" +
                  assetBaseCount(initiator ?? "") +
                  " bases recorded)",
                url: target,
              });
            }
          }

          /* Response shape only (type, declared length, jetfuel tags):
             a 200 that is a 281-byte jetfuel reject and a 200 that is a
             real flow step look identical by status alone (#812). Fixed
             allowlist, never a cookie or an arbitrary header. */
          const shape = ["content-type", "content-length", "x-jf-tag", "x-jf-presentation"]
            .map((n) => {
              const v = resp.headers.get(n);
              return v ? (n === "content-type" ? v.split(";")[0] : n.replace(/^content-/, "").replace(/^x-/, "") + " " + v).slice(0, 60) : "";
            })
            .filter(Boolean)
            .join(", ");
          DIAG.stage(traceId, "UPSTREAM_RESPONSE", {
            url: hopUrl,
            message: "upstream status " + resp.status + (shape ? " (" + shape + ")" : ""),
          });
          /* #745 pin 277: a slow upstream answer is a reload-driver
             candidate (a site boot watchdog fires on it), so ring it
             with the elapsed dispatch-to-response time; the trace
             scopes the row to the requesting client. */
          {
            const upMs = Date.now() - (tSend || t0);
            if (upMs >= 1000) {
              DIAG.emit({
                traceId,
                requestId: traceId,
                category: "UPSTREAM",
                cause: "upstream",
                severity: "warning",
                stage: "UPSTREAM_RESPONSE",
                message: "slow upstream response: status " + resp.status + " after " + upMs + "ms (#745)",
                url: hopUrl,
              });
            }
          }
          /* #734: an upstream 4xx/5xx must surface in the user-facing
             diagnostics as a visible status cluster: a browser-level
             resource failure never fires for a proxied response (the
             worker answered), so the ring is the only place a wedge
             shows. 5xx is an error, 4xx a warning; the ring bound keeps
             a burst from flooding an export. */
          recordUpstreamStatus(traceId, resp.status, hopUrl);
          /* #742: a 202 answered with an empty body (the relay-egress
             wedge behind the deepseek.com/en/ white screen) is below the
             #734 400 bound, so it never rings on its own; surface it as
             its own warning cluster. */
          if (resp.status === 202 && (resp.body === null || resp.headers.get("content-length") === "0"))
            recordUpstreamEmptyAccepted(traceId, hopUrl);
          /* #647: an upstream 4xx/5xx body carries the origin's own refusal
             reason (an innertube 400 JSON names the bad field); tee the stream
             and capture a bounded, redacted prefix into the ring so the export
             explains the status instead of just counting it. The page-facing
             branch is untouched. */
          if (resp.status >= 400 && resp.body) {
            try {
              const [pageBranch, diagBranch] = resp.body.tee();
              resp = new Response(pageBranch, { status: resp.status, statusText: resp.statusText, headers: resp.headers });
              const statusForDiag = resp.status;
              void captureErrorBodyPrefix(diagBranch).then((prefix) => {
                if (!prefix) return;
                DIAG.emit({
                  traceId,
                  requestId: traceId,
                  category: "TRANSPORT",
                  severity: "info",
                  stage: "UPSTREAM_RESPONSE",
                  message: "upstream " + statusForDiag + " body prefix (#647): " + redactSecrets(prefix.slice(0, 800)),
                  url: hopUrl,
                });
              });
            } catch {
              /* tee refused: the status line alone still ships */
            }
          }
          /* #580: the page's own error beacon pipeline is firing even
             when the console hook reports zero - make the export show
             it. Deliberately narrow classifier (jserror / gen_204?err=);
             the diagnostic ring's own bound keeps repeated beacons
             from flooding an export. */
          /* #708: an innertube rpc refusal rides HTTP 200 - the
             wrb.fr item in the batched frame carries a null payload
             and a numeric status, so no status gate or beacon
             classifier above ever fires. Sniff a bounded prefix on
             that narrow URL class only; the sniffer row appears in
             addition to the normal served row, and nothing is
             emitted when the batch carried no refusal. */
          if (resp.status < 400 && resp.body && isBatchexecuteUrl(hopUrl)) {
            try {
              const sniffStatus = resp.status;
              const [pageBranch, diagBranch] = resp.body.tee();
              resp = new Response(pageBranch, { status: sniffStatus, statusText: resp.statusText, headers: resp.headers });
              void captureErrorBodyPrefix(diagBranch).then((prefix) => {
                const refusals = parseWrbRefusals(prefix);
                if (!refusals.length) return;
                const names = formatWrbRefusals(refusals);
                DIAG.emit({
                  traceId,
                  requestId: traceId,
                  category: "SERVICE_WORKER",
                  severity: "warning",
                  stage: "UPSTREAM_RESPONSE",
                  message: "batchexecute rpc refusal over HTTP 200 (#708): " + names,
                  url: hopUrl,
                });
                const sniffMs = Date.now() - t0;
                netLogPush({
                  method: e.request.method,
                  traceId,
                  path: internalUrl,
                  dest: target,
                  status: sniffStatus,
                  ms: sniffMs,
                  bytes: -1,
                  rtype,
                  verdict: "engine: batchexecute rpc refused: " + names,
                  transport: "engine",
                  detail: { internalUrl, ttfb: sniffMs },
                });
              });
            } catch {
              /* tee refused: the 200 body ships untouched */
            }
          }
          if (isErrorBeaconUrl(hopUrl)) {
            DIAG.emit({
              traceId,
              requestId: traceId,
              category: "SERVICE_WORKER",
              severity: "warning",
              stage: "UPSTREAM_RESPONSE",
              message: "page error beacon delivered (fetch-borne; invisible to the console hook) (#580)",
              url: hopUrl,
            });
          }
          /* A 3xx that escaped the hop loop - cap reached, a hop whose
             one-shot body cannot replay, or no resolvable Location - is
             surfaced to the page with a mapped Location. For
             navigations the browser follows that Location itself, so
             a looping upstream chain shows up as repeated visible
             reloads (one surfaced hop per MAX_REDIRECT_HOPS engine
             hops, until the browser's own redirect cap kills the
             chain). Mark the surface so DevTools can explain the
             reload cycle instead of leaving it mysterious. */
          if (resp.status >= 300 && resp.status < 400 && resp.headers.get("location")) {
            DIAG.emit({
              traceId,
              requestId: traceId,
              category: "TRANSPORT",
              cause: "proxy",
              severity: "info",
              stage: "UPSTREAM_RESPONSE",
              message:
                "redirect surfaced to the page (hop cap " + MAX_REDIRECT_HOPS +
                " or unreplayable hop); the browser follows the mapped Location itself, " +
                "so a looping upstream chain reloads the page in cycles",
              url: target,
            });
          }
          /* Stage E: the SW-followed hop chain is the authority on the
             final destination; a transport-exposed final URL is the
             fallback. */
          const finalUrl = typeof resp.url === "string" ? resp.url : "";
          const finalDest = hopUrl !== target ? hopUrl : finalUrl && finalUrl !== target ? finalUrl : undefined;
          /* #288: webRequest response/completion events carry the URL
             of the hop that produced this response; an extension's
             host permissions are then evaluated against the REAL
             response URL, so a redirect from A to B can no longer hand
             B's headers/status to an extension only permitted for A. */
          const wrDetailsFinal = { ...wrDetails, url: finalDest ?? hopUrl };
          if (finalDest) {
            DIAG.stage(traceId, "REDIRECTED", { url: target, message: "final destination " + finalDest });
            /* #110: the hop chain is also the authority on where the
               served document actually lives. The context established
               before the upstream fetch carries the pre-redirect target,
               so a navigation that landed on a different origin
               (google.com -> www.google.com is the live case) left every
               relative URL the page builds resolving against the
               pre-redirect origin, and origin-specific upstream endpoints
               (google.com/async/hpba 404s where www.google.com serves the
               AI Mode panel batch) silently die. Replace the client's
               context with the final destination - the same atomic
               establish-or-update the pre-fetch establishment is, at the
               seam where the truth is first known. Subresource redirects
               keep the document's entry (rule: subresource routes never
               touch it). */
            if (
              e.request.mode === "navigate" ||
              isWorkerDestination(e.request.destination)
            ) {
              const navClient = e.resultingClientId || e.clientId;
              /* #596: same client-kind decision as the pre-transport seam. */
              const navKind = e.request.destination === "worker" || e.request.destination === "sharedworker" ? e.request.destination : "window";
              /* #611: the redirect-hop re-establishment must carry the
                 same surface flag or it would replace the context
                 and wipe it mid-navigation. */
              /* #708 run 12: the same subframe stamp on the
                 redirect-hop re-establishment, or the hop would
                 wipe it mid-navigation. */
              /* #708 run 21: the same browsing-surface vouch,
                 resolved once at the serve seam above. */
              const estNav = navClient
                ? establishContext(VCTX, navClient, finalDest, navKind, reqMintedHandle, e.request.destination === "iframe", surfaceVouched)
                : null;
              /* #831: settle the pending context promise armed at navigation start */
              if (navClient) settleVctxPending(navClient, estNav);
              if (estNav)
                capContexts(VCTX, VCTX_CAP);
              if (e.request.mode === "navigate") {
                sriClearClient(SRI, navClient);
                /* #527: same lifecycle note as the pre-transport clear. */
                cspClearClient(CSPREG, navClient);
              }
            }
          }
          /* 1.4 Boride: capture Set-Cookie into the per-origin jar before
             hostile-header surgery strips it from the page view. A 3xx
             that surfaced (hop cap, unresolvable or unreplayable hop)
             still lands here, captured against its own hop URL. */
          const admitted = credsEligible(finalDest ?? hopUrl) ? applySetCookie(finalDest ?? hopUrl, jarHeaders(resp), cookieClientId) : [];
          /* #35 (browser E2E): the page's document.cookie getter is
             synchronous, so the bootstrap keeps an optimistic copy; a
             Set-Cookie admitted on this fetch/XHR response was invisible
             to the page until its NEXT read. Push the fresh jar view to
             the requesting client's docCookie port right after
             admission, so the copy corrects itself. Unknown client
             (SW-initiated fetch, navigation) is a no-op inside. */
          if (admitted.some((r) => r.stored || r.deleted)) {
            void pushDocCookieView(e.clientId);
            /* #254: keep the jar write alive past this fetch event. */
            e.waitUntil(flushJarPersist());
          }
          /* #52: a solved Anubis challenge hands its cookies back through
             the ordinary jar admission above; flag the handoff so hosts
             can react (detect-only, never a solve). */
          if (isPassChallenge(target) || (hopUrl !== target && isPassChallenge(hopUrl)))
            DIAG.emit({
              traceId,
              requestId: traceId,
              category: "CHALLENGE",
              cause: "challenge",
              severity: "info",
              stage: "UPSTREAM_RESPONSE",
              message: "challenge pass-through: cookies captured for " + target,
              url: target,
            });
          if (isPassChallenge(target) || (hopUrl !== target && isPassChallenge(hopUrl)))
            /* #451: the pass-challenge response outcome, status class only. */
            CAPTCHA_TRACE.observe({ attemptId: traceId, stage: "VERIFY_OUTCOME", outcome: outcomeOf(resp.status), url: target, note: "challenge pass-through response" });
          /* #451 follow-up: the response seam. Every challenge-host
             response carries its HTTP outcome class: a verify-family
             response closes the attempt (VERIFY_OUTCOME), a challenge
             frame reports the handshake outcome, everything else is
             the asset outcome. Records state the outcome class only;
             verify-family records stay URL-less for the same
             sitekey reason as the request seam. */
          {
            const ctUrl = hopUrl !== target && challengeHostHint(hopUrl) ? hopUrl : target;
            const provider = challengeHostHint(ctUrl);
            if (provider) {
              const verify = isCaptchaVerifyUrl(ctUrl);
              const frame = e.request.destination === "iframe" || e.request.destination === "frame";
              CAPTCHA_TRACE.observe({
                attemptId: traceId,
                clientId: e.resultingClientId || e.clientId,
                provider,
                stage: verify ? "VERIFY_OUTCOME" : frame ? "FRAME_HANDSHAKE" : "ASSET_LOAD",
                outcome: outcomeOf(resp.status),
                ...(verify ? {} : { url: ctUrl }),
                note: verify ? "verify-family response outcome" : frame ? "challenge frame response outcome" : "challenge asset response outcome",
              });
            }
          }
          const headers = stripHostile(resp.headers);
          /* Issue #2: engine routes serve their own origin. The preserved
             target ACAO (e.g. "https://excalidraw.com") fails the CORS
             check Chromium applies to module and crossorigin script
             responses - they download but never execute. The engine's own
             CORS facts replace the target's; cross-origin consumers fail
             closed (see app/src/cors.ts). */
          applyEngineCors(headers, self.location.origin, e.request.credentials);
          /* #521: DNR response-header operations run first; the
             webRequest listeners then see the DNR-modified set (the
             same ordering as the request stage). */
          DNR.applyResponseHeaders({ ...wrDetailsFinal, initiator }, headers);
          /* webRequest.onHeadersReceived: blocking listeners may replace
             the response header set the page will see. */
          const rHeaders = WEBREQ.headersReceived(wrDetailsFinal, resp.status, headers);
          const outHeaders = rHeaders ?? headers;
          /* #521: webRequest.onResponseStarted - upstream responses
             only (cache hits report onCompleted without network, so
             firing here would claim activity that never happened),
             after the final response header set is settled and before
             any body byte streams; describes the final-hop URL
             (#288). */
          WEBREQ.responseStarted(wrDetailsFinal, resp.status);
          /* #452: opt-in, strictly deny-only CSP on HTML documents.
             The live response carries original headers; every
             unsupported policy is left stripped (not passed through). */
          if (experimentalEnabled("cspTranslation")) {
            const cspDoc = DOC_DESTS.has(dest.toLowerCase());
            const docClient = e.resultingClientId || e.clientId;
            applyExperimentalCsp(outHeaders, resp.headers,
              resp.headers.get("content-type") ?? "", cspDoc);
            /* #527: source-list directives have no safe browser-side
               translation onto the shared engine origin, so the
               engine enforces them itself at the fetch seam. The
               plan belongs to the navigating client (its subresource
               fetches carry that clientId) and installs from the
               same HTML document shape the browser-side seam
               accepts. Every navigation rebuilds the plan from the
               upstream header; nothing persists across pages. */
            if (
              cspDoc &&
              docClient &&
              /^(?:text\/html|application\/xhtml\+xml)(?:\s*;|\s*$)/i.test(
                (resp.headers.get("content-type") ?? "").trim())
            ) {
              const rawCsp = resp.headers.get("content-security-policy");
              if (rawCsp && (finalDest ?? target)) {
                const eng = planEngineCsp(rawCsp, finalDest ?? target);
                cspSetClient(CSPREG, docClient, eng);
                const seg = engineCspMarker(eng);
                if (seg) {
                  const cur = outHeaders.get("x-zl-csp");
                  outHeaders.set("x-zl-csp", cur ? cur + "; " + seg : seg);
                }
              }
            }
          }
          outHeaders.set("x-zl-proxy", "1");
          /* Finding 1: a 3xx that reached the page (hop cap reached, no
             Location, or a hop whose one-shot body cannot replay) must not
             hand the browser a target-host URL: map Location to an engine
             route so the follow stays inside the engine. The hop's
             Set-Cookie was already captured (hop loop or just above). */
          /* Any status that carries a Location (201/202 and any a webRequest
             listener re-added), not only surfaced 3xx: it names the target
             host, and a fetch() consumer resolving the mapped value
             against the engine origin gets a working engine route. */
          if (outHeaders.has("location")) {
            /* #543: the mapped route keeps the destination fragment raw
               on the committed URL (native anchor scroll and
               location.hash), and the encoded payload stays
               fragment-free. Unresolvable values stay as-is. */
            mapLocationHeader(outHeaders, finalDest ?? target);
          }
          /* #32 follow-up: Refresh is functional, not informational, so its
             url= is mapped to an engine route instead of stripped -
             a delayed refresh must stay inside the engine. Same-page
             refresh (no url=) carries no destination and passes. */
          mapRefreshHeader(outHeaders, finalDest ?? target);
          /* #256 contract: onResponse hooks are best-effort observers,
             fired without awaiting (edits ignored, throws isolated). */
          void applyOnResponse(plugins, target, resp.status, outHeaders);
          /* #487: same response selector as the page-cache hit path.
             It keeps rewrite behavior independent from Wisp/relay
             transport rules, and never auto-demotes required passes. */
          const plan = planResponseTransit(decision, resp.headers.get("content-type") ?? "", dest, target, policyRule, resp.headers);
          const dec = plan.decision;
          if (experimentalEnabled("adaptiveTransit"))
            traceDecision({ subsystem: "transport", rule: "adaptive-shadow",
              original: decision.mode, result: plan.strategy + ":" + plan.evidence,
              resource: rtype, traceId }, true);
          traceDecision({ subsystem: "transport", rule: "adaptive-picker", original: dec.mode,
            result: plan.strategy + ":" + plan.evidence, resource: rtype, traceId });
          if (dec.mode === "NativeTransit" && dec.reason === "POLICY_NATIVE")
            traceDecision({ subsystem: "policy", rule: policyRule!.id, original: target, result: "native", resource: rtype, traceId });
          const cdnCgiNative = isCdnCgiUrl(target);
          /* #95: same explainable-decision event on the response path
             (every document, stylesheet and transformed script body
             lands here, so the reason is in the diag stream, not just
             the opt-in tracing ring). */
          if (dec.mode === "RewriteFallback")
            DIAG.stage(traceId, "TRANSPORT_FALLBACK", { url: target, message: dec.reason + (dec.ruleId ? " (policy " + dec.ruleId + ")" : "") });
          traceDecision({ subsystem: "transport", rule: dec.mode, original: target, result: reasonOf(dec) ?? dec.mode, resource: rtype, traceId });
          if (finalDest)
            traceDecision({ subsystem: "transport", rule: "redirect", original: target, result: finalDest, resource: rtype, traceId });
          transitRecord(traceId, target, dec);
          netLogPush({
            method: e.request.method, traceId,
            path: internalUrl,
            dest: target,
            status: resp.status,
            ms: Date.now() - t0,
            bytes: Number(resp.headers.get("content-length") ?? -1),
            verdict: plugins?.length ? "pass:" + plugins.length : undefined,
            rtype: classifyRtype(dest, resp.headers.get("content-type") ?? ""),
            rewritten: DOC_DESTS.has(dest) && isHtml(resp) ? "html" : isCss(resp) ? "css" : isJs(resp, dest) && (dest === "script" || dest === "") ? "js" : undefined,
            transport: dec.mode,
            fallbackReason: reasonOf(dec),
            finalDest,
            detail: mkDetail(resp),
          });
          /* Opt-in response body transform (1.1): only when an intercept
             handler declared one AND the size gate passes. Documents and
             stylesheets are excluded (the streaming rewriter owns
             those); transformed responses are never page-cached. */
          const flatOut: Record<string, string> = {};
          outHeaders.forEach((v, k) => (flatOut[k] = v));
          const rIc = runResponseInterception({
            url: target,
            status: resp.status,
            rtype,
            headers: flatOut,
          });
          if (rIc.headers) {
            for (const [k, v] of Object.entries(rIc.headers)) outHeaders.set(k, v);
          }
          /* #552: the streaming transform arm. Same eligibility as the
             buffered arm (never documents or stylesheets: the
             streaming rewriter owns those), but NO size gate: the raw
             body pipes through the declared TransformStream with
             native backpressure, so unknown-length and large bodies
             transform too. Fail open, decided before any byte flows: a
             known content-length over the declared maxInputBytes never
             enters the pipe (the raw body serves untouched). Engine-
             own routes (/zl-bw/, the prelude, the engine assets) return
             from the fetch handler long before this site, so a stream
             transform can never touch engine-owned control assets.
             A transform changes the body length, so a stale upstream
             content-length must never reach the page (the browser
             honors it and truncates or hangs the body). */
          if (
            rIc.stream &&
            !(DOC_DESTS.has(dest) && isHtml(resp)) &&
            !isCss(resp) &&
            resp.body
          ) {
            const st = rIc.stream;
            const clen = Number(resp.headers.get("content-length") ?? -1);
            if (!(clen >= 0 && clen > st.maxInputBytes)) {
              const g = zlStreamGuards(st.maxInputBytes, st.firstOutputMs);
              outHeaders.delete("content-length");
              WEBREQ.completed({ ...wrDetailsFinal, statusCode: resp.status });
              return new Response(
                resp.body
                  .pipeThrough(g.upstream)
                  .pipeThrough(st.stream)
                  .pipeThrough(g.downstream),
                { status: resp.status, headers: outHeaders },
              );
            }
          }
          if (rIc.body && !(DOC_DESTS.has(dest) && isHtml(resp)) && !isCss(resp)) {
            const clen = Number(resp.headers.get("content-length") ?? -1);
            if (clen >= 0 && clen <= BODY_LIMIT) {
              /* The buffered transform changes the body length too: a
                 stale upstream content-length would truncate a grown
                 body or hang a shrunk one, so it never reaches the
                 page. */
              outHeaders.delete("content-length");
              WEBREQ.completed({ ...wrDetailsFinal, statusCode: resp.status });
              return new Response(rIc.body(await resp.text()), {
                status: resp.status,
                headers: outHeaders,
              });
            }
          }
          /* The upstream content type, used by the rewrite branches
             below (charset resolution, honest classification). */
          const respCt = resp.headers.get("content-type") ?? "";
          /* #531 SRI: fresh scripts and stylesheets with a live
             expectation verify over raw upstream bytes before any
             transform runs; a blocked body never reaches the page. */
          if (
            e.request.method === "GET" &&
            resp.body &&
            resp.status >= 200 &&
            resp.status < 300 &&
            (dest === "script" || dest === "style")
          ) {
            const freshExp = sriExpectation(SRI, e.clientId, target);
            if (freshExp) {
              const freshBytes = await resp.arrayBuffer();
              const freshVerdict = await sriVerifyBytes(
                freshBytes, freshExp, freshBytes.byteLength > SRI_VERIFY_BYTE_CAP,
              );
              outHeaders.set("x-zl-sri", freshVerdict);
              if (freshVerdict === "blocked") {
                DIAG.emit({
                  category: "BLOCKED",
                  severity: "warning",
                  message: "subresource integrity check failed for " + dest,
                  url: target,
                });
                return sriBlockedResponse(dest, resp.status);
              }
              resp = new Response(freshBytes, {
                status: resp.status,
                statusText: resp.statusText,
                headers: resp.headers,
              });
            }
          }
          /* #35 (browser E2E): script/worker JS bodies flow through a
             serve-time transform below (specifier pass, worker
             prelude), and each of those branches stores its TRANSFORMED
             copy itself. Storing the raw body here as well would race
             the transformed put and could serve an unrewritten second
             visit, so the raw store skips exactly the union of the
             transformed branches. Documents and stylesheets keep the
             raw store: their cache hits re-run the streaming
             rewriter. Content-type-less document responses are never
             stored either: only the fresh path can sniff them (issue
             C), a cached copy would serve the second visit
             unrewritten. */
          const workerServe = isWorkerDestination(e.request.destination) && !!resp.body;
          /* #47: destination "" JS (fetch/XHR + eval) transforms too,
             so its raw store must be skipped exactly like script-dest
             JS - the branch below stores the transformed copy. */
          const policyNativeJs = dec.mode === "NativeTransit" && dec.reason === "POLICY_NATIVE";
          const scriptServe =
            JS_TRANSFORM_DESTS.has(e.request.destination) && isJs(resp, e.request.destination) && !!resp.body && !policyNativeJs && !cdnCgiNative;
          if (
            e.request.method === "GET" &&
            !workerServe &&
            !scriptServe &&
            !(DOC_DESTS.has(dest) && respCt === "")
          ) {
            void pageCacheStore(e.request, resp.clone(), false, finalDest, cookieClientId);
          }
          /* #158/#159: script and worker destinations must never
             receive an HTML or CSS body: module scripts hard-fail the
             whole graph on the MIME mismatch, classic scripts execute
             the body as JS (live: claude's bundle SyntaxError), and SPA
             catch-alls answer missing module paths with a 200 HTML
             document. When the upstream body is explicitly HTML or CSS
             the script destination gets an honest JS-typed comment
             carrying the upstream status and type instead, so module
             loading reports a clean failure and the rest of the graph
             proceeds. JS bodies, typeless responses and every other
             destination stay untouched. */
          const sct = resp.headers.get("content-type") ?? "";
          if (needsScriptBodyMask(dest, e.request.destination, sct)) {
            recordMaskedScript(target, e.request.referrer, target);
            WEBREQ.completed({ ...wrDetailsFinal, statusCode: resp.status });
            return maskedScriptResponse(resp.status, sct);
          }
          /* #414: HTML MIME alone does not make a document. PHP APIs
             and HTML-fragment fetches are application data: document
             rewriting would inject bootstrap scripts into their return
             values. The cached path uses this same destination gate. */
          /* #492-class: the challenge completed upstream (the
             clearance cookie landed with the fetch); commit the
             re-anchor instead of parking the document on the
             engine-owned challenge URL. */
          if (challengeReanchor && resp.status >= 200 && resp.status < 400) {
            const ratid = DIAG.trace(e.resultingClientId || e.clientId);
            DIAG.emit({
              requestId: ratid,
              traceId: ratid,
              category: "CHALLENGE",
              cause: "challenge",
              severity: "info",
              stage: "RESPONSE_RECEIVED",
              message: "pass-challenge navigation re-anchored to the page handle",
              url: challengeReanchor,
            });
            /* #451: the re-anchored pass-challenge response outcome. */
            CAPTCHA_TRACE.observe({ attemptId: ratid, stage: "VERIFY_OUTCOME", outcome: outcomeOf(resp.status), url: target, note: "pass-challenge re-anchored" });
            return new Response(null, { status: 302, headers: { location: challengeReanchor } });
          }
          /* #787: a same-origin path-changing hop chain leaves the
             browser-committed URL on the pre-redirect tail while the
             served document (and its virtual context, #110) live on
             the final destination, so page-side relative resolution
             computes at the wrong base (the MotionMark "start test"
             404 class). Answer the navigation with one same-origin
             302 to a fresh handle minted for the final destination,
             exactly like the prel/marker/context re-anchors above;
             the reloaded request decodes to the final destination,
             which no longer hops, so this cannot loop. Cross-origin
             and query-only hops keep the in-place serve: the #110
             context swap already covers them. The destination gate
             is DOC_DESTS, not "document" alone: in split mode the
             proxied page loads in a pane iframe, so the navigation
             destination is "iframe" and a document-only gate never
             fires (the pin-286 miss). */
          if (
            finalDest &&
            e.request.method === "GET" &&
            e.request.mode === "navigate" &&
            DOC_DESTS.has(dest) &&
            resp.status >= 200 &&
            resp.status < 400 &&
            (isHtml(resp) || respCt === "")
          ) {
            let reanchor = false;
            try {
              const from = new URL(target);
              const to = new URL(finalDest);
              reanchor = from.origin === to.origin && from.pathname !== to.pathname;
            } catch {
              reanchor = false;
            }
            if (reanchor) {
              const navLoc =
                (queryRoutesEnabled() ? navCommitLocation(finalDest) : null) ??
                buildNavHandleUrl(finalDest, NAVH_TTL_MS);
              if (navLoc) {
                DIAG.stage(traceId, "REDIRECT_REANCHOR", {
                  url: target,
                  message: "same-origin path hop; re-anchored to " + finalDest,
                });
                netLogPush({
                  method: e.request.method,
                  traceId,
                  path: url.pathname + url.search,
                  dest: finalDest,
                  status: 302,
                  rtype: classifyRtype(reqDest(e.request), ""),
                  ms: 0,
                  bytes: 0,
                  verdict: "engine: navigation re-anchored to the final redirect destination (#787)",
                  transport: "engine",
                  detail: { internalUrl: navLoc, ttfb: 0 },
                });
                return new Response(null, { status: 302, headers: { location: navLoc } });
              }
            }
          }
          /* dec.mode === "RewriteFallback" keeps the gate in lockstep with the
             planner: a cf-mitigated challenge document (CF_CHALLENGE_VERBATIM)
             or /cdn-cgi/ document serves verbatim, never rewrite-streamed. */
          if (DOC_DESTS.has(dest) && (isHtml(resp) || respCt === "") && resp.body && !cdnCgiNative && dec.mode === "RewriteFallback") {
            curStage = "REWRITE_STARTED";
            DIAG.stage(traceId, "REWRITE_STARTED", { url: target, message: "html rewrite stream wired" });
            traceDecision({ subsystem: "rewriter", rule: "html", original: target, result: "streaming", resource: rtype, traceId });
            /* Main-frame document loads feed the webNavigation bridge;
               subresource fetches do not arrive in navigate mode. */
            if (e.request.mode === "navigate") {
              WEBNAV.committed(target);
              HISTORY.noteVisit(target);
            }
            const csInject = csInjectUrls(target, e.request, e.request.referrer);
            /* #551: cosmetic styles for this document, from the same
               engine the network matcher answers from. Gated on the
               zl:adblock toggle, the per-site zl:rules override and
               the captcha/anti-bot allowlist exactly like network
               blocking (rules.ts); "" when they do not apply. */
            const cosmeticStyle = await ghosteryCosmeticsForDocument(engineRules, target, dest, traceId);
            const rewriteDone = () => {
              /* webNavigation.onCompleted + webRequest.onCompleted:
                 the document stream (and with it the navigation) is
                 done. */
              WEBNAV.completed(target);
              WEBREQ.completed({ ...wrDetailsFinal, statusCode: resp.status });
            };
            if (respCt !== "") {
              /* Issue B: the rewritten body is re-encoded UTF-8; the
                 served content-type must say so, or a legacy upstream
                 charset corrupts the page. */
              outHeaders.set("content-type", utf8ContentType(respCt));
              return new Response(
                rewriteStream(
                  resp.body, finalDest ?? target, rule, csInject, respCt, rewriteDone, true, docSri, docMap,
                  /* #532: the effective-base delivery seam. */
                  (vb) => pushVbase(e.clientId ?? "", e.resultingClientId ?? "", vb),
                  traceId,
                  /* #551: the cosmetic <style> rides the init splice. */
                  cosmeticStyle,
                  /* #714 gsign-b8: the sentinel document's parent
                     virtual path rides the init splice. */
                  bscframeDoc(finalDest ?? target) ? await sentinelAncPath(e) : undefined,
                  /* #819: speculative subresource prefetch off the live
                     document stream. */
                  (items) => prefetchSinkFor(e, initiator).push(items),
                  /* #714 gsign-b11: a framed document keeps top/parent
                     location reads native (the renamed symbol read on a
                     cross-origin embedder Window throws SecurityError). */
                  e.request.destination === "iframe" || e.request.destination === "frame",
                ),
                {
                  status: resp.status,
                  headers: outHeaders,
                },
              );
            }
            /* Issue C: a content-type-less response to a document
               destination is sniffed on its first chunk exactly the
               way the browser sniffs navigations: html joins the
               rewrite path (served as utf-8 html), anything else
               passes the raw bytes through untouched. */
            const sniffReader = resp.body!.getReader();
            const { value: sniffHead } = await sniffReader.read();
            if (sniffHead && sniffsAsHtml(sniffHead)) {
              outHeaders.set("content-type", "text/html; charset=utf-8");
              return new Response(
                rewriteStream(
                  sniffReader, finalDest ?? target, rule, csInject, "text/html", rewriteDone,
                  true, docSri, docMap,
                  /* #532: the sniffed document folds the same. */
                  (vb) => pushVbase(e.clientId ?? "", e.resultingClientId ?? "", vb),
                  traceId,
                  /* #551: same splice for the sniffed document. */
                  cosmeticStyle,
                  /* #714 gsign-b8: same init-splice channel for the
                     sniffed sentinel document. */
                  bscframeDoc(finalDest ?? target) ? await sentinelAncPath(e) : undefined,
                  /* #819: speculative subresource prefetch off the sniffed
                     document stream. */
                  (items) => prefetchSinkFor(e, initiator).push(items),
                  /* #714 gsign-b11: same frame-mode arm for the sniffed
                     document. */
                  e.request.destination === "iframe" || e.request.destination === "frame",
                ),
                {
                  status: resp.status,
                  headers: outHeaders,
                },
              );
            }
            return new Response(rawFrom(sniffHead, sniffReader, finalDest ?? target), {
              status: resp.status,
              headers: outHeaders,
            });
          }
          if (isCss(resp) && resp.body && !cdnCgiNative) {
            /* 2.4 Bromide: standalone stylesheets stream through the wasm
               CSS rewriter (previously a one-shot pass over a fully
               buffered body). Completion events fire at stream end, like
               the HTML path. Issue B: decoded with the upstream charset,
               served UTF-8 with the header saying so. */
            curStage = "REWRITE_STARTED";
            DIAG.stage(traceId, "REWRITE_STARTED", { url: target, message: "css rewrite stream wired" });
            traceDecision({ subsystem: "rewriter", rule: "css", original: target, result: "streaming", resource: rtype, traceId });
            outHeaders.set("content-type", utf8ContentType(respCt));
            return new Response(
              cssRewriteStream(resp.body, finalDest ?? target, respCt, () => {
                DIAG.stage(traceId, "REWRITE_COMPLETED", { url: target, category: "REWRITE" });
                WEBREQ.completed({ ...wrDetailsFinal, statusCode: resp.status });
              }),
              {
                status: resp.status,
                headers: outHeaders,
              },
            );
          }
          if (isWorkerDestination(e.request.destination) && resp.body) {
            /* 1.6 Hydride: classic/shared worker scripts get the prelude
               prepended (importScripts routing, worker WebSocket bridge).
               2.3 Selenide: an active fingerprint profile is compiled
               into a worker-context init script and prepended too
               (WorkerNavigator + OffscreenCanvas surfaces).
               #554: a module worker script fetch carries the same
               destination and mode as a classic one (Chromium sends
               "same-origin" for both, so a mode gate can never split
               them), so both kinds take the specifier pass here:
               import/export-from specifiers are routed in the body
               (a classic worker body has none and the pass is a
               no-op), and bare specifiers resolve through the owning
               page's recorded import map, which a worker never
               inherits natively. A text pass cannot run on a chunked
               stream, so the body is buffered once; worker scripts
               are not first-paint documents. */
            curStage = "REWRITE_STARTED";
            DIAG.stage(traceId, "REWRITE_STARTED", { url: target, message: "worker prelude + specifier pass" });
            traceDecision({ subsystem: "rewriter", rule: "worker-imports", original: target, result: "rewritten", resource: rtype, traceId });
            const refPage = e.request.referrer
              ? referrerDest(e.request.referrer, "")
              : null;
            const wrPk = refPage ? pageKeyOf(refPage, self.location.origin) : null;
            /* The importer for the body's top-level imports is the worker
               script itself; scopes match against its page-space URL. */
            const wrBare = wrPk
              ? (spec: string) => resolveBareImportFor(MAPS, wrPk, target, spec)
              : undefined;
            /* #456: total candidate buffering bound. An over-cap worker
               body streams through byte-identical: the prelude still
               prepends (the runtime seams must hold) but the specifier,
               literal and location passes skip. ponytail: bare
               specifiers inside a >2 MiB worker body go native; raise
               or special-case when a real site needs it. */
            /* The buffered read is transport work: a cut body (see
               boundedBodyWithMidbodyRetry) classifies as TRANSPORT, not
               a rewrite failure. */
            curStage = "UPSTREAM_RESPONSE";
            const bbW = await withLargeBodyGate(resp, () =>
              boundedBodyWithMidbodyRetry(resp, refetchFinalHop, traceId, target));
            curStage = "REWRITE_STARTED";
            if (bbW.over) {
              netLogAnnotateRewrite(traceId, "js-body-cap");
              DIAG.stage(traceId, "RAW_BODY_CAP", { url: target, message: "worker body over the buffering cap serves verbatim (#456)" });
              const preW =
                "self.__ZL_PREFIX__=" + JSON.stringify(currentPrefix()) + ";\n" +
                "self.__ZL_SITE__=" + JSON.stringify(siteToken(target)) + ";\n" +
                (await workerPrelude()) +
                "\nself.__zlPreludeInit&&self.__zlPreludeInit(" + JSON.stringify(encodeDestLegacy(target)) + ");\n";
              WEBREQ.completed({ ...wrDetailsFinal, statusCode: resp.status });
              outHeaders.set("content-type", utf8ContentType(respCt));
              return new Response(passthroughStream(new TextEncoder().encode(preW), bbW.head, bbW.rest), {
                status: resp.status,
                headers: outHeaders,
              });
            }
            const src = rewriteModuleWorkerImports(
              currentPrefix(),
              target,
              self.location.origin,
              decodeBody(bbW.bytes.buffer as ArrayBuffer, respCt),
              wrBare,
            );
            const preludeW = getFpWorkerScript() ?? (await siteProfileFor(target))?.workerScript ?? "";
            const prelude =
              "self.__ZL_PREFIX__=" + JSON.stringify(currentPrefix()) + ";\n" +
              "self.__ZL_SITE__=" + JSON.stringify(siteToken(target)) + ";\n" +
              (await workerPrelude()) +
              "\nself.__zlPreludeInit&&self.__zlPreludeInit(" + JSON.stringify(encodeDestLegacy(target)) + ");\n" +
              (preludeW ? "\n" + preludeW : "");
            /* #580: the rewrite is done the moment the composed body
               exists - emit the completion stage here like the HTML
               and CSS stream paths do at stream end, so a worker
               serve can never sit REWRITE_STARTED in an export. */
            DIAG.stage(traceId, "REWRITE_COMPLETED", { url: target, category: "REWRITE" });
            WEBREQ.completed({ ...wrDetailsFinal, statusCode: resp.status });
            /* #35: the page cache holds the composed copy (prelude +
               rewritten specifiers); a stored raw body would serve a
               second visit unrewritten. Issue B: the body decodes with
               the upstream charset and the composed copy serves as
               UTF-8, which the served header says. */
            outHeaders.set("content-type", utf8ContentType(respCt));
            const out = new Response(prelude + src, { status: resp.status, headers: outHeaders });
            if (e.request.method === "GET")
              void pageCacheStore(e.request, out.clone(), false, finalDest, cookieClientId);
            return out;
          }
          /* #35 (browser E2E): page <script type="module"> bodies. An
             external module script folds its import specifiers against
             the document URL before any script runs, so "./mapi.js" in
             a proxied page resolved against the opaque engine route,
             missed the route table and 404'd. The same serve-time text
             pass the module workers get (2.3 Selenide) rewrites the
             specifiers here; dynamic import() in a classic script
             resolves the same way, so every script-destination JS body
             takes the pass (a no-op for bodies without specifiers).
             #47: destination "" JS (fetch/XHR + eval) takes it too -
             HTML and CSS rewrite by content type with no destination
             gate, JS alone was gated. Inline module scripts are a
             rewriter gap (#36): the parser path, not this seam. */
          if (JS_TRANSFORM_DESTS.has(e.request.destination) && isJs(resp, e.request.destination) && resp.body && !policyNativeJs && !cdnCgiNative) {
            curStage = "REWRITE_STARTED";
            /* #539: the response's own status class is observe-only
               evidence. An upstream 3xx/4xx/5xx or a challenge-flagged
               body is upstream's answer, never proof the rewrite broke
               the site: an application 404 is indistinguishable from
               an upstream one at this seam, so no status demotes. */
            recordServeFailure(target, classifyServeFailure(resp.status, null, isChallengeMitigated(resp.headers)));
            DIAG.stage(traceId, "REWRITE_STARTED", { url: target, message: "page script specifier + body pass" });
            traceDecision({ subsystem: "rewriter", rule: "script-imports", original: target, result: "rewritten", resource: rtype, traceId });
            /* #456: total candidate buffering bound. An over-cap
               script body streams through byte-identical; the
               specifier, literal and location passes skip it. */
            /* Same burst-cut lane as the worker seam above. */
            curStage = "UPSTREAM_RESPONSE";
            const bbS = await withLargeBodyGate(resp, () =>
              boundedBodyWithMidbodyRetry(resp, refetchFinalHop, traceId, target));
            curStage = "REWRITE_STARTED";
            if (bbS.over) {
              netLogAnnotateRewrite(traceId, "js-body-cap");
              DIAG.stage(traceId, "RAW_BODY_CAP", { url: target, message: "script body over the buffering cap serves verbatim (#456)" });
              WEBREQ.completed({ ...wrDetailsFinal, statusCode: resp.status });
              return new Response(passthroughStream(null, bbS.head, bbS.rest), {
                status: resp.status,
                headers: outHeaders,
              });
            }
            const jsRaw = decodeBody(bbS.bytes.buffer as ArrayBuffer, respCt);
            let src = rewriteModuleWorkerImports(currentPrefix(), target, self.location.origin, jsRaw);
            /* #449: an origin-pinning script body (anchored ^https?:
               regex, the gapi-class loader) keeps its URL literals
               verbatim - the rewriter skips the literal pass inside
               rewriteJsBody; this records the machine-readable skip
               on the request's netLog row, the tracing ring and the
               diag stream. The frame-buster and globals passes still
               run; the runtime seams keep every request on the
               engine. */
            /* #618: a relaxed owner page (accounts.google.com) runs
               the literal pass on pinned bodies too, so the probe and
               its skip telemetry stay off for it. */
            /* #451: a reCAPTCHA widget release script relaxes the
               skip by its own URL: unmediated, its RPC base literal
               escapes to a real cross-origin anchor iframe and the
               #112 co= seam never fires (the sorry-wall press class). */
            const pinRelaxed = originPinningRelaxed(initiator) || recaptchaReleaseScript(target);
            let pinnedScript = false;
            if (!pinRelaxed) {
              try {
                pinnedScript = await scriptPinsOrigins(src);
              } catch {
                pinnedScript = false;
              }
            }
            if (pinnedScript) {
              netLogAnnotateRewrite(traceId, "js-pinned");
              traceDecision({ subsystem: "rewriter", rule: "origin-pinning", original: target, result: "literal-skip", resource: rtype, traceId });
              DIAG.stage(traceId, "PINNED_SCRIPT", { url: target, message: "literal pass skipped: anchored origin-pinning regex (#449)" });
            } else if (pinRelaxed) {
              netLogAnnotateRewrite(traceId, "js-pin-relaxed");
              traceDecision({ subsystem: "rewriter", rule: "origin-pinning", original: target, result: "literal-pass-relaxed", resource: rtype, traceId });
            }
            /* #46: external script bodies get the URL-literal +
               frame-buster pass inline scripts get. Specifiers run
               first: the routes they emit are root-relative, so the
               literal pass leaves them alone. A wasm load failure must
               not 502 the script - the specifier output still serves. */
            /* #487 phase 4: corroborated, opt-in learned recovery may
               skip the literal pass on the NEXT serve for this origin
               (never a replay, never mid-document; the specifier pass
               and the runtime seams stay). A manual KDL native rule
               already won at policyNativeJs above. */
            const afterSpecifiers = src;
            let literalOut: string | null = src;
            /* #724: the siteconfig literal-rewrite "off" rule gates
               this seam (the cache-hit path's twin): hardcoded DATA
               literals serve verbatim for the ruled host; the
               specifier pass above and every runtime seam stay. */
            if (rule.literalRewrite === "off") {
              netLogAnnotateRewrite(traceId, "js-site-literal-off");
              traceDecision({ subsystem: "rewriter", rule: "site-literal-rewrite-off", original: target, result: "literal-skip", resource: rtype, traceId });
              DIAG.stage(traceId, "SITE_LITERAL_OFF", { url: target, message: "literal pass skipped: siteconfig literal-rewrite \"off\" (#724)" });
              literalOut = src;
            } else if (adaptiveTransitEnabled() && literalPassDemotion(target)) {
              netLogAnnotateRewrite(traceId, "js-adaptive-recovery");
              DIAG.stage(traceId, "ADAPTIVE_RECOVERY", { url: target, message: "literal pass skipped: corroborated body-pass failures (#487 phase 4)" });
              noteDemotionServed(target);
              literalOut = null;
            } else {
              try {
                /* #714 gsign-b11: the owning client's context knows the
                   frame-ness (a subframe context = top/parent reads stay
                   native in the globals pass). */
                src = await rewriteJsBody(src, target, initiator, recaptchaReleaseScript(target), !!ctx?.subframe);
                literalOut = src;
              } catch (err) {
                literalOut = null;
                recordBodyPassFailure(target, traceId);
                DIAG.emit({
                  category: "REWRITE",
                  severity: "error",
                  message: "script body pass failed",
                  technicalReason: String(err),
                  url: target,
                });
              }
            }
            /* #487 phase 2: the ACTUAL transformation class, proven by
               the rewriter's own outputs. A proven-unchanged body still
               serves through this pipeline and is never reclassified
               native: a textual no-diff is not site-level proof. */
            const jsOutcome = planJsServeOutcome(jsRaw, afterSpecifiers, literalOut);
            recordJsServeOutcome(target, jsOutcome);
            if (jsOutcome.provenUnchanged) netLogAnnotateRewrite(traceId, "js-proven-unchanged");
            else if (jsOutcome.literalChanged) netLogAnnotateRewrite(traceId, "js-literal-rewritten");
            else if (jsOutcome.specifierChanged) netLogAnnotateRewrite(traceId, "js-specifier-rewritten");
            /* #580: same completion contract as HTML/CSS - the page
               script's transformation class is fully decided above, so
               the stage emits here instead of leaving the trace stuck
               at REWRITE_STARTED (the Google AI Mode / Twitch exports
               showed 0 completions for large JS bodies and made a
               telemetry gap look like a hung stream). */
            DIAG.stage(traceId, "REWRITE_COMPLETED", { url: target, category: "REWRITE" });
            WEBREQ.completed({ ...wrDetailsFinal, statusCode: resp.status });
            /* Issue B: the decoded-with-upstream-charset body is
               re-encoded UTF-8 by the string Response constructor;
               the served header must say so. */
            outHeaders.set("content-type", utf8ContentType(respCt));
            const out = new Response(src, { status: resp.status, headers: outHeaders });
            if (e.request.method === "GET")
              void pageCacheStore(e.request, out.clone(), false, finalDest, cookieClientId);
            return out;
          }
          WEBREQ.completed({ ...wrDetailsFinal, statusCode: resp.status });
          /* #96: surfaceNotModified above - a SW-served 304 cannot
             complete a page fetch, so the revalidation result is
             converted to a marked 200. */
          if (resp.status === 304) return surfaceNotModified(outHeaders);
          /* #102: a 204/205 answering a navigation commits an empty
             document - the embedder sees a blank frame and no error,
             the exact intermittent-blank the beta reported. No
             Content is not a navigable response; surface the honest
             error page instead of the silent empty commit.
             #742: same class for a 202 with an empty body (relay-egress
             wedge: the navigation commits a white document with no
             error anywhere). */
          const emptyNav =
            resp.status === 204 ||
            resp.status === 205 ||
            (resp.status === 202 && (resp.body === null || resp.headers.get("content-length") === "0"));
          if (e.request.mode === "navigate" && emptyNav)
            return new Response(
              errorPage({
                route: url.pathname + url.search,
                category: "route",
                engineVersion: ZEOLITE_VERSION,
                reason:
                  "upstream answered the navigation with " +
                  resp.status +
                  (resp.status === 202 ? " Accepted and an empty body" : " No Content"),
                traceId,
                status: 502,
              }),
              { status: 502, headers: { "content-type": "text/html; charset=utf-8" } },
            );
          /* 1.7 Sulfide: attachment responses join the download
             registry. #90: the detection + registration now live in the
             downloads subsystem (adoptResponse); the body stays a
             stream - a counting passthrough forwards every chunk
             untouched, so the browser keeps writing the file to disk
             and nothing is buffered whole. The request destination
             rides along: only navigations register (the destination
             gate in ./downloads). */

          /* #685 follow-up (CF_CHALLENGE_ZONE_RELABEL): a cf-mitigated
             challenge document still serves verbatim except one relabeled
             literal - the inline `cZone: '<site host>'` becomes
             `cZone: location.hostname`. The chl_page orchestrator refuses
             to mount the Turnstile widget unless location.hostname ===
             cZone (deobfuscated lc(); on mismatch it shows "Unable to
             connect to the website" and returns before the
             challenges.cloudflare.com api.js load), and on the opaque /j/
             realm the hostname is the engine host, so the site-host cZone
             never matches (live: rumble.com, dash.cloudflare.com @2c1799b
             - zero widget requests; with the relabel the widget mounts).
             Fail-open only over the size cap: under it the
             storage-firewall prelude (#694) always splices and the cZone
             relabel applies when the literal exists; over the cap the raw
             body streams untouched (residual, documented on #694).
             Never solves or bypasses a challenge. Challenge docs are 403 +
             no-store, so they are never page-cached and this fresh path
             is the only serving path. */
          if (
            dec.reason === "CF_CHALLENGE_VERBATIM" &&
            DOC_DESTS.has(dest) &&
            isHtml(resp) &&
            resp.body &&
            e.request.method === "GET"
          ) {
            const zoneClen = Number(resp.headers.get("content-length") ?? -1);
            if (zoneClen < 0 || zoneClen <= CHALLENGE_ZONE_PATCH_CAP) {
              const zoneText = await resp.text();
              /* #809: the challenged host drives the display-only zone
                 label script and the loop detector's host key (the
                 wall heading renders the relabeled cZone, which names
                 the engine host on the /j/ realm). */
              const zoneHost = originOf(target)?.host ?? "";
              /* #694: a verbatim serve never exposes the engine's raw
                 storage: the firewall prelude shadows indexedDB/caches
                 for the engine-own zl- and zeolite- prefixed names before the doc
                 first script runs, then the cZone relabel applies as
                 before. The body always changes, so the stale upstream
                 content-length never survives and the re-encoded UTF-8
                 content-type is forced. */
              const fired = spliceChallengeFirewall(zoneText, zoneHost || undefined);
              const zonePatched = relabelChallengeZone(fired);
              if (fired !== zoneText)
                DIAG.stage(traceId, "CHALLENGE_FIREWALL", {
                  url: target,
                  message: "storage-firewall prelude spliced into the verbatim challenge serve (#694: engine-own zl- and zeolite- prefixed names denied in the doc realm)",
                });
              if (zoneHost)
                DIAG.stage(traceId, "CHALLENGE_ZONE_LABEL", {
                  url: target,
                  message: "display-only zone label spliced in: the wall heading names " + zoneHost + ", not the engine host (#809)",
                });
              if (fired !== zonePatched)
                DIAG.stage(traceId, "CHALLENGE_ZONE_RELABEL", {
                  url: target,
                  message: "inline cZone relabeled to location.hostname so the Turnstile hostname gate passes on the /j/ realm",
                });
              /* #809: count the serve for the loop detector. A challenge
                 whose widget can never complete on the engine origin
                 (hostname-bound sitekey) restarts forever; the detector
                 emits one CHALLENGE warning per host per window scoped
                 to the live client, so Diagnostics explains the loop
                 instead of a silent reload cycle. Detection only. */
              const zoneProvider: ChallengeProvider = /challenges\.cloudflare\.com|turnstile/i.test(zoneText)
                ? "turnstile"
                : /hcaptcha/i.test(zoneText)
                  ? "hcaptcha"
                  : /recaptcha/i.test(zoneText)
                    ? "recaptcha"
                    : "unknown";
              recordChallengeServe(zoneHost, e.resultingClientId || e.clientId, zoneProvider);
              outHeaders.delete("content-length");
              outHeaders.set("content-type", utf8ContentType(respCt));
              return new Response(zonePatched, { status: resp.status, headers: outHeaders });
            }
          }
          const dl = adoptResponse(
            target,
            resp,
            outHeaders,
            resp.status,
            e.request.destination,
            /* #541: navigations carry the a[download] intent probe so
               anchor downloads register like attachment ones. */
            e.request.mode === "navigate" ? { url: url.href, clientId: e.clientId } : undefined,
          );
          if (dl) return dl;
          return new Response(resp.body, { status: resp.status, headers: outHeaders });
        } catch (err) {
          /* #95: the failure names the stage the request actually
             broke at; the classifier maps that stage to an honest
             category and cause (a rewrite failure was mislabeled
             TRANSPORT/upstream before). */
          const failure = classifyStageFailure(curStage);
          /* #539: a transport or rewrite-stage failure on a JS serve
             destination is observe-only evidence. The only demoting
             signal remains the literal pass's own throw, recorded at
             its own catch; a decode or transport failure never
             demotes. */
          if (JS_TRANSFORM_DESTS.has(e.request.destination))
            recordServeFailure(target, classifyServeFailure(null, failure.cause === "rewrite" ? "rewrite" : "transport", false));
          DIAG.failure({
            traceId,
            category: failure.category,
            cause: failure.cause,
            stage: curStage,
            message: "proxied request failed at " + curStage.toLowerCase().replace(/_/g, " "),
            technicalReason: errDetail(err),
            url: target,
          });
          WEBREQ.errorOccurred({ ...wrDetails, url: lastHopUrl, error: String(err) });
          /* Issue E: no transitRecord - errored, never completed (the
             netLog row carries the failure). */
          netLogPush({
            method: e.request.method, traceId,
            path: internalUrl,
            dest: target,
            status: 0,
            rtype: classifyRtype(dest, ""),
            ms: Date.now() - t0,
            bytes: -1,
            err: String(err),
            transport: decision.mode,
            fallbackReason: reasonOf(decision),
            detail: mkDetail(),
          });
          /* Issue #3: failed navigations answer with the engine-owned
             error page (one honest category line, reason, trace id,
             retry, zl-error meta). Issue #32: the target URL is not
             printed - it lives in the privileged rings (netLog /
             diagnostics) and the embedder's devtools only, and the
             reason line is URL-redacted on the page. Every other
             destination keeps the honest 502 plain text body -
             subresources get no UI. */
          if (e.request.mode === "navigate") {
            return new Response(
              errorPage({
                route: url.pathname + url.search,
                category: classifyFailure(String(err)),
                engineVersion: ZEOLITE_VERSION,
                reason: String(err),
                traceId,
                status: 502,
                attribution: failure.cause === "upstream" ? "upstream" : "engine",
                httpProceed: httpProceedHref(url) ?? undefined,
              }),
              { status: 502, headers: { "content-type": "text/html; charset=utf-8" } },
            );
          }
          return new Response(`zeolite: upstream fetch failed: ${String(err)}`, {
            status: 502,
            headers: { "content-type": "text/plain" },
          });
        }
      })();
  })();
  /* The route-decode body above (boot gates, handle decoding, the
     virtual-context resolution) has no try/catch of its own: a
     rejection there used to arm respondWith with a rejected promise,
     which the browser answers with a bare net::ERR_FAILED instead of
     the engine's honest error page. The same honest shape the
     pipeline's own catch produces now closes that seam, and the
     failure is recorded rather than swallowed. */
  e.respondWith(
    responsePromise.catch((err: unknown) => {
      /* #708: the ring row makes the pre-dispatch failure visible in
         the KDL network export (failing-stage verdict plus stack head);
         the DIAG failure joins on the row's trace id. */
      const traceId = rowPreDispatchFail(e, url, "orchestration", 502, err);
      DIAG.failure({
        traceId,
        category: "SERVICE_WORKER",
        cause: "failure",
        message: "request orchestration failed before the engine pipeline",
        technicalReason: errDetail(err),
        url: url.href,
      });
      if (e.request.mode === "navigate") {
        return new Response(
          errorPage({
            route: url.pathname + url.search,
            category: classifyFailure(String(err)),
            engineVersion: ZEOLITE_VERSION,
            reason: String(err),
            status: 502,
            attribution: "engine",
            httpProceed: httpProceedHref(url) ?? undefined,
          }),
          { status: 502, headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      return new Response(`zeolite: request failed: ${String(err)}`, {
        status: 502,
        headers: { "content-type": "text/plain" },
      });
    }),
  );
  void responsePromise.then(finishGhosteryHold, finishGhosteryHold);
}

/** #112 follow-up: dereference a route token embedded in an UPSTREAM
    destination. A proxied page's JS reads location.pathname, which is
    the opaque engine route, so an absolute URL built as <real origin> +
    location.pathname carries the token as the target path and 404s
    upstream. The engine can decode its own routes: when the embedded
    path is a decodable route (keyed token, with recoverPath covering
    token+plaintext concatenations, or a nav handle inside its TTL) and
    the decoded origin equals the destination's own origin, the page
    meant the decoded page - fetch the decoded path with the request's
    own query, exactly like a normal engine route. Token decode is
    MAC-verified, so a foreign path that merely looks like a route
    fails closed and passes through untouched. */
/** LB #76 HTTPS-only: the proceed-anyway link for a navigation that
    failed after the upgrade. The route still encodes the original
    cleartext destination, so the page can offer exactly one
    escape: reload this route with zlHttpOk=1, which exempts the
    host for the session and fetches it over cleartext. Null when
    the upgrade is off, the route does not decode to a cleartext
    destination, or the host is already exempt. */
export function httpProceedHref(url: URL): string | null {
  if (!isHttpsUpgrade()) return null;
  let orig: string | null = null;
  try {
    if (url.pathname.startsWith(NAVH + "/")) {
      const t = url.pathname.slice(NAVH.length + 1).split(/[?#]/)[0];
      orig = decodeNavHandle(t.split("/")[0]);
    } else if (isEnginePath(url.pathname)) {
      orig = decodePath(url.pathname);
      if (!orig) orig = recoverPath(url.pathname);
    }
  } catch {
    orig = null;
  }
  if (!orig || !orig.startsWith("http://")) return null;
  if (httpExemptHas(orig)) return null;
  const sep = url.search ? "&" : "?";
  return url.pathname + url.search + sep + "zlHttpOk=1";
}

/** #143 follow-up: recover the destination of a NAVH-prefix tail that
    is not a bare handle token. Suffix-bearing tails (<token>/<suffix>)
    are page-built appends to location.pathname: resolve the suffix
    against the page-path append base (the client virtual context URL,
    the token own destination as the fallback), NOT directory
    semantics - the page meant <real page path>/<suffix>. Bare tails
    are relative fetches the URL parser resolved against the opaque
    location (which drops the token): resolve with ordinary URL
    semantics against the context. A token-shaped bare tail that does
    not decode returns null - the honest strand. Pure: the caller owns
    the navigation gate and the 404. */
export function navhTailDest(
  tail: string,
  contextUrl: string | null,
  tokenShaped: boolean,
  tokenDest: (token: string) => string | null,
): string | null {
  const pageBase = (u: string | null): string | null => {
    if (!u) return null;
    try {
      const p = new URL(u);
      return p.origin + p.pathname;
    } catch {
      return null;
    }
  };
  const resolved = (base: string): string | null => {
    try {
      return new URL(tail, base).href;
    } catch {
      return null;
    }
  };
  const slash = tail.indexOf("/");
  if (slash >= 0) {
    const head = tail.slice(0, slash);
    const tokenBase = pageBase(tokenDest(head));
    if (tokenBase || tokenShaped) {
      /* <token>/<suffix>: a page-built append to the opaque route -
         the URL parser drops the token segment whenever it resolves
         a relative input, so a token-bearing tail is never a
         parser resolution. */
      /* #144: a new-shape handle parks the page at
         <handle>/<token>/<real path>, so a page append arrives as
         <real path>/<append> - an ABSOLUTE path from the root, not a
         relative one. When the client context confirms it (the
         context's own path prefixes the tail), resolve against the
         context ORIGIN; the append base below would double the
         path. Legacy tails (an append to a bare token) never match
         their own context path this way. */
      if (!tokenBase && contextUrl) {
        try {
          const cu = new URL(contextUrl);
          /* the parked tail has no leading slash (it follows the
             token segment), the context path does: compare stripped. */
          const cp = cu.pathname.startsWith("/") ? cu.pathname.slice(1) : cu.pathname;
          const abs = tail.slice(slash + 1);
          if (cp !== "" && (abs === cp || abs.startsWith(cp + "/"))) {
            return new URL(abs, cu.origin + "/").href;
          }
        } catch {
          /* fall through to the append base */
        }
      }
      /* #395: a token-shaped head that does not decode (an expired
         handle) still parks the page on the handle form, so the tail
         after the token is a full path from the root: resolve against
         the context ORIGIN. The old page-path base treated the
         document path as a directory and doubled it
         (/dir/page/dir/assets/x.js 404s upstream). */
      let base = tokenBase;
      if (!base && contextUrl) {
        try {
          base = new URL(contextUrl).origin + "/";
        } catch {
          base = null;
        }
      }
      if (!base) return null;
      if (!base.endsWith("/")) base += "/";
      try {
        return new URL(tail.slice(slash + 1), base).href;
      } catch {
        return null;
      }
    }
    /* Parser-resolved relative against the opaque location: the URL
       parser dropped the token, so ordinary URL semantics against
       the page context are the page intent. */
    return contextUrl ? resolved(contextUrl) : null;
  }
  /* Bare tail: a token-shaped one that did not decode is a rotation
     strand (null); a path-like one resolves against the context. */
  if (contextUrl && !tokenShaped) return resolved(contextUrl);
  return null;
}

export function derefSelfRoute(target: string, engineOrigin: string): string {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  /* #755: scheme-glued join - page JS wrote "https://" +
     location.origin + <rewritten route path>, which parses as host
     "https"/"http" and pathname "//<engine authority>/<route>/<tail>",
     and the rewriter minted the whole garbage string as a route
     destination. Unwrap the glued layer once, then decode the embedded
     engine route below exactly like any other foreign URL carrying
     one. The token MAC is the only gate; the glued authority is
     never trusted. */
  let glued = false;
  if ((u.host === "http" || u.host === "https") && u.pathname.startsWith("//")) {
    try {
      u = new URL(u.host + ":" + u.pathname + u.search);
      glued = true;
    } catch {
      return target;
    }
    if (!/^https?:$/.test(u.protocol)) return target;
  }
  if (!glued && u.origin === engineOrigin) return target;
  const p = currentPrefix();
  if (
    !u.pathname.startsWith(NAVH + "/") &&
    !u.pathname.startsWith(p) &&
    !u.pathname.startsWith("/zl/")
  )
    return target;
  let decoded: string | null = null;
  if (u.pathname.startsWith(NAVH + "/")) {
    decoded = decodeNavHandlePath(u.pathname.slice(NAVH.length + 1).split(/[?#]/)[0]);
  } else {
    decoded = decodePath(u.pathname);
    if (!decoded) decoded = recoverPath(u.pathname);
  }
  if (!decoded) return target;
  let du: URL;
  try {
    du = new URL(decoded);
  } catch {
    return target;
  }
  /* Cross-origin decode is the AI-overview asset class: the rewriter
     minted this route for an asset on a sibling host (gstatic et al)
     and page JS rebuilt it as <page origin> + location.pathname. The
     token is MAC-authenticated, so dereferencing to the minted
     destination adds no capability: the page could fetch the same
     route on the engine origin directly. */
  return du.origin + du.pathname + (u.search || du.search);
}

/** #112: reCAPTCHA's enterprise endpoints validate the site key against
    the co= param (base64 of the embedding page's origin, '=' padded as
    '.'). The page's JS computes it from window.location.origin, which
    the engine can never virtualize (LegacyUnforgeable), so every
    proxied embed sends the engine origin and the widget answers
    "Invalid domain for site key". This seam rewrites a co= that names
    this deployment to the virtual origin of the embedding page (the
    browser-observed client context, with the decoded referrer as
    fallback). An unknown embedding origin stays unmodified (#436). Rendering fidelity only: the challenge
    itself is never solved or bypassed. */
export function virtualRecaptchaCo(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  if (u.host !== "www.google.com" && u.host !== "www.recaptcha.net") return target;
  if (!u.pathname.startsWith("/recaptcha/")) return target;
  const m = /([?&])co=([^&]*)/.exec(u.search);
  if (!m || !m[2]) return target;
  let dec: string;
  try {
    dec = atob(percentDecode(m[2]).replace(/\./g, "="));
  } catch {
    return target;
  }
  /* Only a co= that names THIS deployment is ours to fix; any other
     value is an origin the page genuinely chose. */
  if (dec !== engineOrigin && dec !== engineOrigin + ":443" && dec !== engineOrigin + ":80")
    return target;
  const home = referrerOrigin(referrer, initiator);
  if (!home) return target;
  let vu: URL;
  try {
    vu = new URL(home);
  } catch {
    return target;
  }
  const port = vu.port ? "" : vu.protocol === "https:" ? ":443" : ":80";
  const co = btoa(vu.origin + port).replace(/=+$/, (p) => ".".repeat(p.length));
  return u.href.replace(m[0], m[1] + "co=" + co);
}

/** The Google apps widget (ogs.google.com /widget/) receives an
    origin= built by page JS from window.location.origin
    (LegacyUnforgeable, the #112 co= class), so upstream always sees
    the engine origin and the widget never renders. Virtualize an
    origin= that names this deployment at the seam the engine owns;
    rendering fidelity only. */
export function virtualOgsOrigin(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  if (u.host !== "ogs.google.com") return target;
  if (!u.pathname.startsWith("/widget/")) return target;
  const m = /([?&])origin=([^&]*)/.exec(u.search);
  if (!m || !m[2]) return target;
  let dec: string;
  try {
    dec = decodeURIComponent(m[2]);
  } catch {
    return target;
  }
  /* Only an origin= that names THIS deployment is ours to fix; any
     other value is an origin the page genuinely chose. */
  if (dec !== engineOrigin && dec !== engineOrigin + ":443" && dec !== engineOrigin + ":80")
    return target;
  /* Without a verified page origin there is no honest widget-side
     fallback, so the request passes through unchanged. */
  let parent: string | null = referrerOrigin(referrer, initiator);
  /* #703 wild class: the engine origin is never an honest widget
     parent - the widget answering for the proxy origin is exactly
     what upstream rejects - so an engine-origin parent (an
     engine-shaped initiator) is discarded, not trusted. */
  if (parent === engineOrigin || parent === engineOrigin + ":443" || parent === engineOrigin + ":80")
    parent = null;
  /* #703 wild class: the injector (phase 2) appends the page's zlNavh
     query handle to every engine-origin URI the page builds, so the
     widget URL itself carries the MAC-verified page origin even when
     the referrer is the strict-policy origin form (undecodable) and
     the client context is absent or engine-shaped. #633/#634 trust:
     live token first, then the MAC-verified expired token
     (origin-only payload, so only the origin is ever used). Fail
     closed: no token or no MAC match keeps the passthrough. */
  if (!parent) {
    const tok = queryHandleToken(u.search);
    const decoded = tok === null ? null : decodeNavHandle(tok) ?? decodeNavHandle(tok, { expired: true });
    if (decoded !== null) {
      try {
        parent = new URL(decoded).origin;
      } catch {
        parent = null;
      }
    }
  }
  if (!parent) return target;
  /* The riding engine token never crosses the proxy boundary with the
     repaired widget request: every MAC-verifying zlNavh occurrence
     (live or expired engine history, the #558/#633 contract) is
     stripped from the emitted search, raw-split so every surviving
     param byte round-trips; impostor values fail the MAC by
     definition and keep the documented ride. */
  const wHead = NAVQ_PARAM + "=";
  const wRaw = u.search === "" ? "" : u.search.slice(1);
  const wKept = wRaw.split("&").filter((part) => {
    if (!part.startsWith(wHead)) return true;
    const v = part.slice(wHead.length);
    return decodeNavHandle(v) === null && decodeExpiredNavHandle(v) === null;
  });
  const wSearch = (wKept.length > 0 ? "?" : "") + wKept.join("&");
  const rebuilt = u.origin + u.pathname + wSearch + u.hash;
  return rebuilt.replace(m[0], m[1] + "origin=" + encodeURIComponent(parent));
}

/** #509: the Telegram Login widget loader builds oauth.telegram.org/auth
    with an origin= parameter minted from window.location.origin
    (LegacyUnforgeable, the #112 co= class). Telegram validates origin=
    against the bot pre-registered Allowed URLs, so a virtualized page
    names the engine origin and the login answers NOT_AUTHORIZED. Re-map
    only exact engine-origin parameters using a verified page context;
    everything else is intentionally left untouched. return_to is the
    redirect-target class, a separate issue, and stays as the page sent
    it. */
export function virtualTelegramOrigin(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  if (u.host !== "oauth.telegram.org") return target;
  if (u.pathname !== "/auth") return target;
  const m = /([?&])origin=([^&]*)/.exec(u.search);
  if (!m || !m[2]) return target;
  let dec: string;
  try {
    dec = decodeURIComponent(m[2]);
  } catch {
    return target;
  }
  /* Only an origin= that names THIS deployment is ours to fix; any
     other value is an origin the page genuinely chose. */
  if (dec !== engineOrigin && dec !== engineOrigin + ":443" && dec !== engineOrigin + ":80")
    return target;
  /* Without a verified page origin there is no honest widget-side
     fallback, so the request passes through unchanged. */
  const parent = referrerOrigin(referrer, initiator);
  if (!parent) return target;
  return u.href.replace(m[0], m[1] + "origin=" + encodeURIComponent(parent));
}

/** #605: the Persona KYC widget iframe (bridge.withpersona.com/widget)
    receives an iframe-origin= built by page JS from
    window.location.origin (LegacyUnforgeable, the #112 co= class);
    Persona validates it against the inquiry template's Domain Manager
    allowlist, so a virtualized page names the engine origin and the
    widget document is refused (X-Frame-Options deny). Re-map only
    exact engine-origin parameters using a verified page context;
    everything else is intentionally left untouched, and this repairs
    the request identity the allowlist validates - it does not add any
    site to a customer's allowlist. */
export function virtualPersonaIframeOrigin(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  if (u.host !== "bridge.withpersona.com") return target;
  if (u.pathname !== "/widget") return target;
  const m = /([?&])iframe-origin=([^&]*)/.exec(u.search);
  if (!m || !m[2]) return target;
  let dec: string;
  try {
    dec = decodeURIComponent(m[2]);
  } catch {
    return target;
  }
  /* Only an iframe-origin= that names THIS deployment is ours to fix;
     any other value is an origin the page genuinely chose. */
  if (dec !== engineOrigin && dec !== engineOrigin + ":443" && dec !== engineOrigin + ":80")
    return target;
  /* Without a verified page origin there is no honest widget-side
     fallback, so the request passes through unchanged. */
  const parent = referrerOrigin(referrer, initiator);
  if (!parent) return target;
  return u.href.replace(m[0], m[1] + "iframe-origin=" + encodeURIComponent(parent));
}

/** Hotlink guards compose self-redirect URLs from the page's own
    location view: a guard that decides it was embedded from a foreign
    origin re-navigates the pane to itself with the current location
    stapled into a query param (the utm_source chain class). Under the
    engine the location view names this deployment (#157 keeps the
    origin member native), so every hop staples another engine-origin
    URL into the chain, the nesting grows per hop, and a guard that
    re-checks the param never sees a domain it accepts - the pane
    refreshes forever. Native semantics: a page re-emitting its own
    location names its own origin. Rewrite navigation query param
    values that are exact engine-origin URLs to the re-emitting page's
    origin. Fail closed on engine route tails (a value that is really
    an engine route is derefSelfRoute's class, never planted upstream)
    and on unknown page origin. Only values naming this deployment are
    ours to fix; everything else is what the page genuinely sent. */
export function virtualNavQueryEngineOrigins(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  if (!u.search) return target;
  /* The verified re-emitting page origin; an engine-shaped result is
     discarded, not trusted (#703 wild class). */
  const home = referrerOrigin(referrer, initiator);
  if (!home || home === engineOrigin || home === engineOrigin + ":443" || home === engineOrigin + ":80")
    return target;
  /* Raw-split so every surviving param byte round-trips; only a value
     that percent-decodes to an exact engine-origin URL is rewritten. */
  const heads = [engineOrigin, engineOrigin + ":443", engineOrigin + ":80"];
  const prefix = currentPrefix();
  const changed = u.search.slice(1).split("&").map((part) => {
    const eq = part.indexOf("=");
    if (eq < 1) return part;
    const key = part.slice(0, eq);
    if (key === NAVQ_PARAM) return part;
    const dec = percentDecode(part.slice(eq + 1));
    const head = heads.find((h) => dec.startsWith(h) && (dec.length === h.length || dec[h.length] === "/" || dec[h.length] === "?"));
    if (!head) return part;
    const tail = dec.slice(head.length);
    /* An engine route tail is never a page view: NAVH handles, the
       keyed prefix, legacy /zl/ and the navguard prel marker are the
       engine's own routes, and dereferencing them into a site URL
       would plant route tokens upstream. Skip, fail closed. */
    if (
      tail.startsWith(NAVH + "/") ||
      tail.startsWith(prefix) ||
      tail.startsWith("/zl/") ||
      tail.startsWith(NAVP) ||
      tail.startsWith(NAV)
    )
      return part;
    return key + "=" + encodeURIComponent(home + tail);
  });
  const search = changed.join("&");
  const rebuilt = u.origin + u.pathname + (search ? "?" + search : "") + u.hash;
  return rebuilt === target ? target : rebuilt;
}

/** #483: Google Identity Services embeds the page origin in the origin=
    parameter of /gsi/iframe/select, /gsi/select and /gsi/button; the OAuth
    button flow also uses ss_domain=. A native location read names Zeolite's
    engine origin, which Google cannot recognize as the embedding page.
    Re-map only exact engine-origin parameters using a verified page
    context (or a decodable engine-route referrer). A mismatch, malformed
    input or unknown context is intentionally left untouched. This repairs
    request identity, not Google's server-side OAuth registration checks. */
export function virtualGsiOrigin(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol) || u.host !== "accounts.google.com") return target;
  if (!u.pathname.startsWith("/gsi/") || !u.search) return target;
  let parent: string | null | undefined;
  const fixed = u.search.replace(/([?&])(origin|ss_domain)=([^&]*)/g, (full, sep: string, key: string, raw: string) => {
    let value: string;
    try {
      value = decodeURIComponent(raw);
    } catch {
      return full;
    }
    if (value !== engineOrigin && value !== engineOrigin + ":443" && value !== engineOrigin + ":80")
      return full;
    if (parent === undefined) parent = referrerOrigin(referrer, initiator);
    if (!parent) return full;
    return sep + key + "=" + encodeURIComponent(parent);
  });
  return fixed === u.search ? target : u.href.replace(u.search, fixed);
}

/** #653/#654: the Google Pay payframe and the legacy OAuth iframerpc
    both carry the embedding page's origin in origin= - pay.js builds
    https://pay.google.com/gp/p/ui/payframe?origin=<page origin>&mid=…
    ("Pass in origin because document.referrer inside iframe is empty
    in certain cases", src/pay_frame_helper.js of the google/payjs
    mirror), and platform.js / gapi auth2 builds
    https://accounts.google.com/o/oauth2/iframerpc?action=…&origin=<page
    origin>&client_id=… the same way (f.origin =
    window.location.origin - LegacyUnforgeable, the #112 co= class).
    Both endpoints validate origin= against the OAuth client's
    registered JavaScript origins and fail closed on mismatch, so on
    a virtualized page the parameter names the ENGINE origin and the
    widget dies. Repair only values naming this engine and only on
    these two frame endpoints; an unknown embedding origin stays
    unmodified (#436 no-invention rule), and this repairs the request
    identity the allowlist validates - it does not modify Google's
    server-side registration. mid= / client_id= / action= are not
    engine-derived and ride along untouched. */
export function virtualGoogleFrameOrigin(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  const payframe = u.host === "pay.google.com" && u.pathname.startsWith("/gp/p/ui/payframe");
  const iframerpc = u.host === "accounts.google.com" && u.pathname === "/o/oauth2/iframerpc";
  if ((!payframe && !iframerpc) || !u.search) return target;
  let parent: string | null | undefined;
  const fixed = u.search.replace(/([?&])(origin|parent)=([^&]*)/g, (full, sep: string, key: string, raw: string) => {
    let value: string;
    try {
      value = decodeURIComponent(raw);
    } catch {
      return full;
    }
    if (value !== engineOrigin && value !== engineOrigin + ":443" && value !== engineOrigin + ":80")
      return full;
    if (parent === undefined) parent = referrerOrigin(referrer, initiator);
    if (!parent) return full;
    return sep + key + "=" + encodeURIComponent(parent);
  });
  return fixed === u.search ? target : u.href.replace(u.search, fixed);
}

/** The hCaptcha widget (newassets.hcaptcha.com frames,
    api.hcaptcha.com config/challenge endpoints) receives a host= built
    by page JS from window.location.hostname (LegacyUnforgeable, the
    #112 co= class): hCaptcha validates it against the sitekey's
    registered hostnames, so a virtualized page names the engine host
    and the widget never renders (#433). Virtualize a host= that
    names this deployment at the seam the engine owns; rendering
    fidelity only. */
export function virtualHcaptchaHost(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  if (u.host !== "newassets.hcaptcha.com" && u.host !== "api.hcaptcha.com")
    return target;
  if (u.host === "newassets.hcaptcha.com" && !u.pathname.startsWith("/captcha/"))
    return target;
  if (
    u.host === "api.hcaptcha.com" &&
    !u.pathname.startsWith("/checksiteconfig") &&
    !u.pathname.startsWith("/getcaptcha")
  )
    return target;
  const m = /([?&])host=([^&]*)/.exec(u.search);
  if (!m || !m[2]) return target;
  let dec: string;
  try {
    dec = decodeURIComponent(m[2]);
  } catch {
    return target;
  }
  /* Only a host= that names THIS deployment is ours to fix; any other
     value is a hostname the page genuinely chose. The SDK sends
     window.location.hostname; host and origin forms are accepted so
     a page that built the value differently still gets its real
     host back. */
  let engineHost = "";
  let engineHostname = "";
  try {
    const eo = new URL(engineOrigin);
    engineHost = eo.host;
    engineHostname = eo.hostname;
  } catch {
    return target;
  }
  if (
    dec !== engineHostname &&
    dec !== engineHost &&
    dec !== engineOrigin &&
    dec !== engineOrigin + ":443" &&
    dec !== engineOrigin + ":80" &&
    dec !== engineHost + ":443" &&
    dec !== engineHost + ":80"
  )
    return target;
  /* No honest widget-side fallback exists: without a decoded page
     origin hCaptcha cannot validate the request, so it passes
     through unchanged. */
  const parent = referrerOrigin(referrer, initiator);
  if (!parent) return target;
  let vu: URL;
  try {
    vu = new URL(parent);
  } catch {
    return target;
  }
  return u.href.replace(m[0], m[1] + "host=" + encodeURIComponent(vu.hostname));
}

/** #506: the Twitch player/embed library builds the parent= param
    from window.location.hostname (LegacyUnforgeable, the #112 co=
    class): a virtualized page names the engine hostname, Twitch
    validates parent against the domain actually serving the embed,
    and the player iframe is refused ("embed.twitch.tv refused to
    connect"). Virtualize a parent= that names this deployment at
    the seam the engine owns; parent takes bare domains and one
    parent key is used per domain, so every engine-hostname-valued
    occurrence is rewritten. Rendering fidelity only. */
export function virtualTwitchParent(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  const player = u.host === "player.twitch.tv" && u.pathname === "/";
  const embed = u.host === "embed.twitch.tv" && u.pathname.startsWith("/embed/");
  if (!player && !embed) return target;
  let engineHost = "";
  let engineHostname = "";
  try {
    const eo = new URL(engineOrigin);
    engineHost = eo.host;
    engineHostname = eo.hostname;
  } catch {
    return target;
  }
  let home: string | null | undefined;
  const fixed = u.search.replace(/([?&])parent=([^&]*)/g, (full, sep: string, raw: string) => {
    let value: string;
    try {
      value = decodeURIComponent(raw);
    } catch {
      return full;
    }
    if (
      value !== engineHostname &&
      value !== engineHost &&
      value !== engineOrigin &&
      value !== engineOrigin + ":443" &&
      value !== engineOrigin + ":80" &&
      value !== engineHost + ":443" &&
      value !== engineHost + ":80"
    )
      return full;
    if (home === undefined) home = referrerOrigin(referrer, initiator);
    if (!home) return full;
    let vu: URL;
    try {
      vu = new URL(home);
    } catch {
      return full;
    }
    return sep + "parent=" + encodeURIComponent(vu.hostname);
  });
  return fixed === u.search ? target : u.href.replace(u.search, fixed);
}

/** #735: Nevermined's embed widgets (embed.nevermined.app
    /checkout/order|plan/... and /cards/setup|enroll|delegate) carry
    parentOrigin= built by page JS from window.location.origin
    (LegacyUnforgeable, the #112 co= class): a virtualized page names
    the engine origin, the vendor validates the value against a
    per-organization origin allowlist, and the widget handshake dies
    with onError apiCode. Virtualize a parentOrigin= that names this
    deployment at the seam the engine owns, scoped to the embed host
    and the widget paths; the value is a full origin (scheme included,
    matched exactly incl. explicit :443/:80 forms), so rewrite to the
    referrer-derived page origin. Fail closed: without a usable page
    origin the request passes unchanged - never with an invented one. */
export function virtualNeverminedParentOrigin(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  if (u.host !== "embed.nevermined.app") return target;
  if (!/^\/(?:checkout\/(?:order|plan)\/|cards\/(?:setup|enroll|delegate)(?:[/?]|$))/.test(u.pathname)) return target;
  let engineHost = "";
  let engineHostname = "";
  try {
    const eo = new URL(engineOrigin);
    engineHost = eo.host;
    engineHostname = eo.hostname;
  } catch {
    return target;
  }
  let home: string | null | undefined;
  const fixed = u.search.replace(/([?&])parentOrigin=([^&]*)/g, (full, sep: string, raw: string) => {
    let value: string;
    try {
      value = decodeURIComponent(raw);
    } catch {
      return full;
    }
    if (
      value !== engineHostname &&
      value !== engineHost &&
      value !== engineOrigin &&
      value !== engineOrigin + ":443" &&
      value !== engineOrigin + ":80" &&
      value !== engineHost + ":443" &&
      value !== engineHost + ":80"
    )
      return full;
    if (home === undefined) home = referrerOrigin(referrer, initiator);
    if (!home) return full;
    return sep + "parentOrigin=" + encodeURIComponent(home);
  });
  return fixed === u.search ? target : u.href.replace(u.search, fixed);
}

/** #721: YouTube live-chat loaders build embed_domain= from
    window.location.hostname (LegacyUnforgeable, the #112 co=
    class): a virtualized page names the engine hostname,
    YouTube validates embed_domain against the domain actually
    serving the embedding page, and the chat iframe is refused.
    Virtualize an embed_domain= that names this deployment at
    the seam the engine owns. Rendering fidelity only. */
export function virtualYouTubeEmbedDomain(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  if (!(u.host === "www.youtube.com" && u.pathname === "/live_chat")) return target;
  let engineHost = "";
  let engineHostname = "";
  try {
    const eo = new URL(engineOrigin);
    engineHost = eo.host;
    engineHostname = eo.hostname;
  } catch {
    return target;
  }
  let home: string | null | undefined;
  const fixed = u.search.replace(/([?&])embed_domain=([^&]*)/g, (full, sep: string, raw: string) => {
    let value: string;
    try {
      value = decodeURIComponent(raw);
    } catch {
      return full;
    }
    if (
      value !== engineHostname &&
      value !== engineHost &&
      value !== engineOrigin &&
      value !== engineOrigin + ":443" &&
      value !== engineOrigin + ":80" &&
      value !== engineHost + ":443" &&
      value !== engineHost + ":80"
    )
      return full;
    if (home === undefined) home = referrerOrigin(referrer, initiator);
    if (!home) return full;
    let vu: URL;
    try {
      vu = new URL(home);
    } catch {
      return full;
    }
    return sep + "embed_domain=" + encodeURIComponent(vu.hostname);
  });
  return fixed === u.search ? target : u.href.replace(u.search, fixed);
}

/** #431: MSAL and sibling OAuth SPAs compute redirect_uri from
    window.location.origin (LegacyUnforgeable, the #112 co= class):
    the AAD authorize request names the ENGINE origin, the token
    round-trip lands on a native engine-origin URL the proxy never
    re-enters, and the login chain ends on a blank content-origin
    page (Outlook). Virtualize a redirect_uri whose origin names
    this deployment on the Microsoft authorize endpoints; the path
    and query stay (MSAL appends its own routes to the origin it
    was given) and the state param round-trips untouched. Auth
    fidelity only. */
/** #431/#634: the Microsoft login hosts both authorize seams gate
    on; the #634 replay guard reads the same set, so one helper keeps
    the three uses from drifting apart. */
function isMicrosoftLoginHost(host: string): boolean {
  return (
    host === "login.microsoftonline.com" ||
    host === "login.microsoft.com" ||
    host === "login.live.com"
  );
}

/** Both authorize surfaces the Microsoft login chain uses: the v2
    /oauth2/.../authorize path and MSA's legacy oauth20_authorize.srf
    form (captured live on login.live.com in the #634 ESTS chain, where
    the engine-origin redirect_uri rode upstream unwritten). The token
    seam keeps its own endpoint set (isAuthorizeTokenEndpoint). */
function isMicrosoftAuthorizePath(pathname: string): boolean {
  return (
    (pathname.includes("/oauth2/") && pathname.endsWith("/authorize")) ||
    pathname.endsWith("/oauth20_authorize.srf")
  );
}

export function virtualAuthorizeRedirect(target: string, referrer: string, engineOrigin: string, initiator?: string, rootHome?: string | null): string {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  if (!isMicrosoftLoginHost(u.host)) return target;
  if (!isMicrosoftAuthorizePath(u.pathname)) return target;
  let eo: URL;
  try {
    eo = new URL(engineOrigin);
  } catch {
    return target;
  }
  const ri = /([?&])redirect_uri=([^&]*)/.exec(u.search);
  const st = /([?&])state=([^&]*)/.exec(u.search);
  if ((!ri || !ri[2]) && (!st || !st[2])) return target;
  /* The honest page origin both rewrites land on: the decoded
     referrer's origin, or - when the initiating document was itself
     a stored login page (#634 sso_reload auto-replay) - the root home
     the caller passes (#706 zlNavh lineage). A login-host root home,
     a non-http root home, an undecodable referrer or no referrer at
     all leave pageBase null and every rewrite fail-closed passes
     through unchanged. */
  let pageBase: string | null = null;
  const parent = referrerOrigin(referrer, initiator);
  if (parent) {
    try {
      const pu = new URL(parent);
      if (isMicrosoftLoginHost(pu.host)) {
        if (rootHome && /^https?:\/\//i.test(rootHome)) {
          try {
            const ru = new URL(rootHome);
            if (!isMicrosoftLoginHost(ru.host)) pageBase = ru.origin;
          } catch {
            /* non-URL root home: fail-closed */
          }
        }
      } else {
        pageBase = pu.origin;
      }
    } catch {
      /* undecodable parent: fail-closed */
    }
  }
  let out = u.href;
  let changed = false;
  /* #431: only a redirect_uri whose ORIGIN names THIS deployment is
     ours to fix (the #112 match set, compared post-parse so explicit
     default-port forms normalize); any other value is a page the app
     genuinely registered and round-trips untouched. */
  if (ri && ri[2] && pageBase) {
    let dec: string | null = null;
    try {
      dec = decodeURIComponent(ri[2]);
    } catch {
      dec = null;
    }
    if (dec) {
      try {
        const du = new URL(dec);
        if (du.origin === eo.origin) {
          out = out.replace(
            ri[0],
            ri[1] + "redirect_uri=" + encodeURIComponent(pageBase + du.pathname + (du.search || "")),
          );
          changed = true;
        }
      } catch {
        /* not a URL: not ours */
      }
    }
  }
  /* Live Outlook capture (2026-12-01): MSAL appends the initiating
     page's own URL as the "|"-tail of state (base64url), and with a
     native location that tail names THIS engine origin, so the
     authorize request leaks the proxy origin upstream inside state.
     Scrub only a tail that decodes to a URL whose origin is exactly
     this deployment, landing it on the same honest page origin; the
     id segment and every other byte round-trip untouched. */
  if (st && st[2] && pageBase) {
    let dec: string | null = null;
    try {
      dec = decodeURIComponent(st[2]);
    } catch {
      dec = null;
    }
    if (dec) {
      const parts = dec.split("|");
      const tail = parts[parts.length - 1].replace(/=+$/, "");
      const text = b64uDecodeText(tail);
      if (text) {
        try {
          const tu = new URL(text);
          if (tu.origin === eo.origin) {
            const rebuilt = pageBase + tu.pathname + (tu.search || "");
            const enc = b64uEncode(new TextEncoder().encode(rebuilt));
            const newState = (parts.length > 1 ? parts.slice(0, -1).join("|") + "|" : "") + enc;
            out = out.replace(st[0], st[1] + "state=" + encodeURIComponent(newState));
            changed = true;
          }
        } catch {
          /* tail is not a URL: pass through */
        }
      }
    }
  }
  return changed ? out : target;
}
/** #634: the OAuth2 token exchange presents the redirect_uri the
    authorize step used (RFC 6749 4.1.3: they MUST be identical, and
    AAD enforces it with AADSTS50011). The #431 seam rewrites the
    authorize request's redirect_uri, so the token request's body
    value must be rewritten identically or every login the seam
    touches dies at the exchange: AAD binds the code to the page
    origin at authorize, then the page's MSAL presents the engine
    origin in the urlencoded POST body and is refused. Same match
    set, same honest-fallback rule: only a body redirect_uri whose
    origin names THIS deployment is ours to fix, and a value that
    never decodes to a page origin passes through unchanged. */
export function virtualAuthorizeTokenBody(body: string, referrer: string, engineOrigin: string, initiator?: string, rootHome?: string | null): string {
  const m = /(^|&)redirect_uri=([^&]*)/.exec(body);
  if (!m || !m[2]) return body;
  let dec: string;
  try {
    dec = decodeURIComponent(m[2].replace(/\+/g, "%20"));
  } catch {
    return body;
  }
  let du: URL;
  let eo: URL;
  try {
    du = new URL(dec);
    eo = new URL(engineOrigin);
  } catch {
    return body;
  }
  if (du.origin !== eo.origin) return body;
  const parent = referrerOrigin(referrer, initiator);
  if (!parent) return body;
  /* #634: the login-host parent rule mirrors the authorize seam: the
     token exchange must present the redirect_uri the authorize step
     used (RFC 6749 4.1.3), so the two seams rewrite together or pass
     through together. #706: the rootHome recovery mirrors the
     authorize seam identically - whatever that seam wrote, the body
     presents, or AADSTS50011 refuses the code at the exchange. */
  let pu: URL;
  try {
    pu = new URL(parent);
  } catch {
    return body;
  }
  if (isMicrosoftLoginHost(pu.host)) {
    if (!rootHome || !/^https?:\/\//i.test(rootHome)) return body;
    let ru: URL;
    try {
      ru = new URL(rootHome);
    } catch {
      return body;
    }
    if (isMicrosoftLoginHost(ru.host)) return body;
    const fixedRoot = encodeURIComponent(ru.origin + du.pathname + (du.search || ""));
    return body.slice(0, m.index) + m[1] + "redirect_uri=" + fixedRoot + body.slice(m.index + m[0].length);
  }
  const fixed = encodeURIComponent(parent + du.pathname + (du.search || ""));
  return body.slice(0, m.index) + m[1] + "redirect_uri=" + fixed + body.slice(m.index + m[0].length);
}

/** #706: the ESTS sign-in document runs in-frame under the engine
    (window.top !== self), so its ssoReload boot loop appends a fresh
    iframe-request-id onto its OWN url on every boot - and the
    committed url the engine re-serves accumulates one id per boot.
    ESTS rejects the accumulated shape with AADSTS9000411 (the
    parameter 'iframe-request-id' is duplicated) and serves the
    ConvergedError error document instead: Outlook's white sign-in
    page. The boot appends the FRESHEST id last, so last-wins dedup
    restores the single-id shape the ESTS boot flow itself minted.
    Only the Microsoft login hosts' authorize endpoints serve this;
    any other url, and a url that never accumulated, passes through
    byte-unchanged. */
export function dedupeMsAuthorizeIframeRequestId(target: string): string {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  if (!isMicrosoftLoginHost(u.host)) return target;
  if (!isMicrosoftAuthorizePath(u.pathname)) return target;
  /* Byte-preserving splice on the raw query: a URLSearchParams
     round-trip re-serializes every other parameter (form-urlencoding
     drift: %20 becomes +, bare tail values gain "="), and this URL
     carries state/PKCE values that must round-trip byte-exact. Only
     the duplicated iframe-request-id segments are cut; every other
     byte survives. The ssoReload boot appends the freshest id last,
     so the last occurrence is the one kept. */
  const si = target.indexOf("?");
  if (si < 0) return target;
  const tail = target.slice(si);
  if (!tail.startsWith(u.search)) return target;
  /* Splice over the query without its leading "?" so a duplicated
     id in first position is matched as well. */
  const q = u.search.slice(1);
  const re = /(^|&)iframe-request-id=[^&]*/g;
  const hits: Array<{ index: number; len: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(q)) !== null) hits.push({ index: m.index, len: m[0].length });
  if (hits.length < 2) return target;
  let kept = "";
  let pos = 0;
  for (let i = 0; i < hits.length - 1; i++) {
    kept += q.slice(pos, hits[i].index);
    pos = hits[i].index + hits[i].len;
    if (hits[i].index === 0 && q[pos] === "&") pos++;
  }
  kept += q.slice(pos);
  return target.slice(0, si) + "?" + kept + tail.slice(u.search.length);
}

/** The token-endpoint shape the #634 body seam serves: the same
    Microsoft host set as the #431 authorize seam, the v2 token path
    and MSA's legacy oauth20_token.srf form. */
export function isAuthorizeTokenEndpoint(target: string): boolean {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return false;
  }
  if (!/^https?:$/.test(u.protocol)) return false;
  if (!isMicrosoftLoginHost(u.host)) return false;
  return (
    (u.pathname.includes("/oauth2/") && u.pathname.endsWith("/token")) ||
    u.pathname.endsWith("/oauth20_token.srf")
  );
}

/** #565: the Disqus Universal Embed Code loader names the page in
    t_u= (t_i=) from the document URL (LegacyUnforgeable, the #112
    co= class): on a virtualized page the parameter names this
    deployment, Disqus validates it against the forum's Trusted
    Domains, and the thread area shows "We were unable to load
    Disqus". Virtualize a t_u=/t_i= whose origin names this
    deployment on the disqus.com embed-comments request at the
    seam the engine owns; an identifier that is not a URL naming
    this deployment is the page's own choice and passes through.
    Rendering fidelity only. */
export function virtualDisqusPageUrl(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  if (u.host !== "disqus.com") return target;
  if (!u.pathname.startsWith("/embed/comments/")) return target;
  let eo: URL;
  try {
    eo = new URL(engineOrigin);
  } catch {
    return target;
  }
  /* No honest widget-side fallback exists: without a decoded page
     URL the trusted-domain check has nothing real to validate, so
     the request passes through unchanged. */
  const page = referrerPageUrl(referrer, initiator);
  if (!page) return target;
  let out = u.href;
  for (const key of ["t_u", "t_i"]) {
    const m = new RegExp("([?&])" + key + "=([^&]*)").exec(new URL(out).search);
    if (!m || !m[2]) continue;
    let dec: string;
    try {
      dec = decodeURIComponent(m[2]);
    } catch {
      continue;
    }
    let du: URL;
    try {
      du = new URL(dec);
    } catch {
      continue;
    }
    if (!/^https?:$/.test(du.protocol)) continue;
    if (du.origin !== eo.origin) continue;
    out = out.replace(m[0], m[1] + key + "=" + encodeURIComponent(page));
  }
  return out;
}

/** #640: the Discourse comments embed (the official embed.js every
    Discourse forum serves) builds its /embed/comments iframe src
    with embed_url=<percent-encoded window.location.href>
    (LegacyUnforgeable, the #112 co= class): on a virtualized page
    the parameter names this deployment, the forum validates it
    against the admin embeddable_hosts allowlist (host plus path
    regexp) and answers the embed_error view, so the comment
    widget never renders. Forums are self-hosted on arbitrary
    domains, so the scope is the path, not a host gate. Rendering
    fidelity only. */
export function virtualDiscourseEmbed(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return target;
  if (u.pathname !== "/embed/comments" && u.pathname !== "/embed/status") return target;
  const m = /([?&])embed_url=([^&]*)/.exec(u.search);
  if (!m || !m[2]) return target;
  let dec: string;
  try {
    dec = decodeURIComponent(m[2]);
  } catch {
    return target;
  }
  let du: URL;
  try {
    du = new URL(dec);
  } catch {
    return target;
  }
  if (du.protocol !== "https:" && du.protocol !== "http:") return target;
  let eo: URL;
  try {
    eo = new URL(engineOrigin);
  } catch {
    return target;
  }
  if (du.origin !== eo.origin) return target;
  /* No honest widget-side fallback exists: EmbeddableHost matches
     host AND path against the admin allowlist, so without the
     decoded page URL there is nothing real to validate and the
     request passes through unchanged. */
  const page = referrerPageUrl(referrer, initiator);
  if (!page) return target;
  return u.href.replace(m[0], m[1] + "embed_url=" + encodeURIComponent(page));
}

/** #637: the Giscus comments widget loader (giscus.app
    client.js) names the page in origin= - and in backLink= and the
    mapping=url term= - from the cleaned location (LegacyUnforgeable,
    the #112 co= class): on a virtualized page the parameter names
    this deployment, giscus validates it against the site's
    giscus.json origins (strict mode) and refuses the widget frame.
    Virtualize a parameter whose URL names this deployment on the
    giscus.app widget request at the seam the engine owns; any other
    value is the page's own choice and passes through. Rendering
    fidelity only. */
export function virtualGiscusOrigin(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  if (u.host !== "giscus.app") return target;
  /* A locale path segment precedes the suffix, so match /widget. */
  if (!u.pathname.endsWith("/widget")) return target;
  let eo: URL;
  try {
    eo = new URL(engineOrigin);
  } catch {
    return target;
  }
  /* No honest widget-side fallback exists: without a decoded page
     URL the origins check has nothing real to validate, so the
     request passes through unchanged. */
  const page = referrerPageUrl(referrer, initiator);
  if (!page) return target;
  let out = u.href;
  for (const key of ["origin", "backLink", "term"]) {
    const m = new RegExp("([?&])" + key + "=([^&]*)").exec(new URL(out).search);
    if (!m || !m[2]) continue;
    let dec: string;
    try {
      dec = decodeURIComponent(m[2]);
    } catch {
      continue;
    }
    let du: URL;
    try {
      du = new URL(dec);
    } catch {
      continue;
    }
    if (!/^https?:$/.test(du.protocol)) continue;
    /* Engine-origin match post-parse: explicit :443/:80 forms
       normalize, following the #112 match set. */
    if (du.origin !== eo.origin) continue;
    /* Keep the matched value's anchor: giscus appends a #<container
       id> for scroll anchoring. */
    out = out.replace(m[0], m[1] + key + "=" + encodeURIComponent(page + (du.hash || "")));
  }
  return out;
}

/** #727: the utterances comments widget loader (utteranc.es
    client.js) names the page in origin= on the utterances.html
    widget frame from the cleaned location (LegacyUnforgeable, the
    #112 co= class): on a virtualized page the parameter names this
    deployment, the frame validates it against the repo's
    utterances.json origins allowlist and refuses every comment
    post. Virtualize a parameter whose URL names this deployment on
    the utteranc.es widget-frame request at the seam the engine
    owns; url= and pathname= carry the page's own choices past the
    seam and ride untouched. Any other origin= value is the page's
    own choice and passes through. Rendering fidelity only. */
export function virtualUtterancesOrigin(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  if (u.host !== "utteranc.es") return target;
  /* Scope to the widget frame exactly; the client.js loader and
     every other path stay untouched (the loader never carries the
     page origin). */
  if (u.pathname !== "/utterances.html") return target;
  let eo: URL;
  try {
    eo = new URL(engineOrigin);
  } catch {
    return target;
  }
  /* No honest widget-side fallback exists: without a decoded page
     URL the origins allowlist has nothing real to validate, so the
     request passes through unchanged. */
  const page = referrerPageUrl(referrer, initiator);
  if (!page) return target;
  const m = /([?&])origin=([^&]*)/.exec(u.search);
  if (!m || !m[2]) return target;
  let dec: string;
  try {
    dec = decodeURIComponent(m[2]);
  } catch {
    return target;
  }
  let du: URL;
  try {
    du = new URL(dec);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(du.protocol)) return target;
  /* Engine-origin match post-parse: explicit :443/:80 forms
     normalize, following the #112 match set. */
  if (du.origin !== eo.origin) return target;
  return u.href.replace(m[0], m[1] + "origin=" + encodeURIComponent(page));
}

/** #672: the CaptchaFox widget loader (cdn.captchafox.com/api.js)
    builds the config request site= from window.location.origin +
    window.location.pathname (LegacyUnforgeable, the #112 co= class):
    the endpoint validates site= against the sitekey's registered site
    and answers 402 site-not-allowed for the engine origin, so the
    widget never renders. Virtualize a site= whose origin names this
    deployment at the seam the engine owns; the page's real URL
    (origin plus true path) is the honest value. */
export function virtualCaptchafoxSite(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  if (u.host !== "api.captchafox.com") return target;
  if (!/^\/captcha\/[^/]+\/config$/.test(u.pathname)) return target;
  const m = /([?&])site=([^&]*)/.exec(u.search);
  if (!m || !m[2]) return target;
  let dec: string;
  try {
    dec = decodeURIComponent(m[2]);
  } catch {
    return target;
  }
  let du: URL;
  try {
    du = new URL(dec);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(du.protocol)) return target;
  /* Only a site= whose origin names THIS deployment is ours to fix;
     any other value is a site the page genuinely chose. */
  if (du.origin !== engineOrigin && du.origin !== engineOrigin + ":443" && du.origin !== engineOrigin + ":80")
    return target;
  /* No honest widget-side fallback exists: without the real page URL
     the registered-site check has nothing real to validate. */
  const page = referrerPageUrl(referrer, initiator);
  if (!page) return target;
  return u.href.replace(m[0], m[1] + "site=" + encodeURIComponent(page));
}

/** The challenge-endpoint shape the #672 body seam serves: the same
    api.captchafox.com host and /captcha/<sitekey>/challenge path
    family the config request uses. */
export function isCaptchafoxChallengeUrl(target: string): boolean {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return false;
  }
  if (!/^https?:$/.test(u.protocol)) return false;
  if (u.host !== "api.captchafox.com") return false;
  return /^\/captcha\/[^/]+\/challenge$/.test(u.pathname);
}

/** #672 follow-up: the challenge POST body names the page host
    (host: window.location.hostname from the same page-side reads as
    the config site=). Repair only a value naming this deployment,
    mirroring the #634 token-body seam; any other shape or value
    passes through unchanged. */
export function virtualCaptchafoxChallengeBody(body: string, referrer: string, engineOrigin: string, initiator?: string): string {
  let engineHost = "";
  let engineHostname = "";
  try {
    const eo = new URL(engineOrigin);
    engineHost = eo.host;
    engineHostname = eo.hostname;
  } catch {
    return body;
  }
  /* No honest widget-side fallback exists: without the real page
     host there is nothing true to name. */
  const parent = referrerPageUrl(referrer, initiator);
  if (!parent) return body;
  let vu: URL;
  try {
    vu = new URL(parent);
  } catch {
    return body;
  }
  const isEngine = (v: string): boolean =>
    v === engineHostname || v === engineHost || v === engineOrigin ||
    v === engineOrigin + ":443" || v === engineOrigin + ":80";
  if (body.replace(/^\s+/, "").startsWith("{")) {
    let obj: unknown;
    try {
      obj = JSON.parse(body);
    } catch {
      return body;
    }
    if (typeof obj !== "object" || obj === null) return body;
    const rec = obj as Record<string, unknown>;
    let touched = false;
    for (const key of ["host", "hostname"]) {
      if (typeof rec[key] === "string" && isEngine(rec[key] as string)) {
        rec[key] = vu.hostname;
        touched = true;
      }
    }
    return touched ? JSON.stringify(obj) : body;
  }
  const m = /(^|&)host=([^&]*)/.exec(body);
  if (!m || !m[2]) return body;
  let dec: string;
  try {
    dec = decodeURIComponent(m[2].replace(/\+/g, "%20"));
  } catch {
    return body;
  }
  if (!isEngine(dec)) return body;
  const fixed = encodeURIComponent(vu.hostname);
  return body.slice(0, m.index) + m[1] + "host=" + fixed + body.slice(m.index + m[0].length);
}

/** #669: the VK Open API loader (vk.com/js/api/openapi.js) names the
    embedding page in url= on the widget endpoints (built from
    location.href or location.protocol + "//" + location.host plus a
    page-relative path) and in location= on the auth transport
    (window.location.hostname) - LegacyUnforgeable reads, the #112
    co= class. VK validates the named domain against the app's
    registered base domain and the widget renders the base-domain
    error instead of the widget; the comments/like/poll threads are
    keyed by the url= value, so an engine-origin url= also
    fragments thread identity. Virtualize values that name this
    deployment at the seam the engine owns; everything else is
    intentionally left untouched. */
export function virtualVkWidgetUrl(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  if (u.host === "vk.com") {
    if (!/^\/(al_)?widget_[a-z]+\.php$/.test(u.pathname)) return target;
    const m = /([?&])url=([^&]*)/.exec(u.search);
    if (!m || !m[2]) return target;
    let dec: string;
    try {
      dec = decodeURIComponent(m[2]);
    } catch {
      return target;
    }
    let du: URL;
    try {
      du = new URL(dec);
    } catch {
      return target;
    }
    if (!/^https?:$/.test(du.protocol)) return target;
    /* Only a url= whose origin names THIS deployment is ours to fix;
       any other value is a page URL the page genuinely chose. */
    if (du.origin !== engineOrigin && du.origin !== engineOrigin + ":443" && du.origin !== engineOrigin + ":80")
      return target;
    /* No honest widget-side fallback exists: without the real page
       URL the base-domain check has nothing real to validate. */
    const page = referrerPageUrl(referrer, initiator);
    if (!page) return target;
    return u.href.replace(m[0], m[1] + "url=" + encodeURIComponent(page));
  }
  if (u.host === "login.vk.com") {
    if (u.searchParams.get("act") !== "openapi") return target;
    const m = /([?&])location=([^&]*)/.exec(u.search);
    if (!m || !m[2]) return target;
    let dec: string;
    try {
      dec = decodeURIComponent(m[2]);
    } catch {
      return target;
    }
    /* The auth transport sends window.location.hostname; host and
       origin forms are accepted so a page that built the value
       differently still gets its real host back (the hcaptcha
       rule). */
    let engineHost = "";
    let engineHostname = "";
    try {
      const eo = new URL(engineOrigin);
      engineHost = eo.host;
      engineHostname = eo.hostname;
    } catch {
      return target;
    }
    if (
      dec !== engineHostname && dec !== engineHost && dec !== engineOrigin &&
      dec !== engineOrigin + ":443" && dec !== engineOrigin + ":80"
    )
      return target;
    const parent = referrerPageUrl(referrer, initiator);
    if (!parent) return target;
    let vu: URL;
    try {
      vu = new URL(parent);
    } catch {
      return target;
    }
    return u.href.replace(m[0], m[1] + "location=" + encodeURIComponent(vu.hostname));
  }
  return target;
}

/* #673: the Yandex SmartCaptcha widget pages name the embedding
   page in host= (window.location.host) and href= (location.href),
   both LegacyUnforgeable reads, the #112 co= class: the widget
   validates host= against the captcha's allowed-domain list and
   renders the wrong-domain error for the engine origin. Virtualize
   values that name this deployment at the seam the engine owns. */
export function virtualYandexCaptchaUrl(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  if (u.host !== "captcha-api.yandex.ru" && u.host !== "smartcaptcha.yandexcloud.net")
    return target;
  /* Widget pages only (checkbox/advanced/backend/challenge), never
     /captcha.js or the /check handshake endpoint. */
  if (
    !/^\/(checkbox|advanced|backend)\.[^/]+\.html$/.test(u.pathname) &&
    !u.pathname.startsWith("/challenge-")
  )
    return target;
  let engineHost = "";
  let engineHostname = "";
  try {
    const eo = new URL(engineOrigin);
    engineHost = eo.host;
    engineHostname = eo.hostname;
  } catch {
    return target;
  }
  let fixed = u.href;
  let changed = false;
  /* host= carries a host value; the loader sends location.host. */
  const hm = /([?&])host=([^&]*)/.exec(u.search);
  if (hm && hm[2]) {
    let hdec = "";
    try {
      hdec = decodeURIComponent(hm[2]);
    } catch {
      hdec = "";
    }
    if (
      hdec &&
      (hdec === engineHostname ||
        hdec === engineHost ||
        hdec === engineOrigin ||
        hdec === engineOrigin + ":443" ||
        hdec === engineOrigin + ":80" ||
        hdec === engineHost + ":443" ||
        hdec === engineHost + ":80")
    ) {
      const parent = referrerOrigin(referrer, initiator);
      if (parent) {
        try {
          fixed = fixed.replace(hm[0], hm[1] + "host=" + encodeURIComponent(new URL(parent).host));
          changed = true;
        } catch {
          /* malformed parent origin passes through */
        }
      }
    }
  }
  /* href= carries the full page URL; virtualize it alongside
     host= so the widget sees one consistent page identity. */
  const am = /([?&])href=([^&]*)/.exec(u.search);
  if (am && am[2]) {
    let adec = "";
    try {
      adec = decodeURIComponent(am[2]);
    } catch {
      adec = "";
    }
    let au: URL | null = null;
    if (adec) {
      try {
        au = new URL(adec);
      } catch {
        au = null;
      }
    }
    if (
      au &&
      /^https?:$/.test(au.protocol) &&
      (au.origin === engineOrigin || au.origin === engineOrigin + ":443" || au.origin === engineOrigin + ":80")
    ) {
      const page = referrerPageUrl(referrer, initiator);
      if (page) {
        fixed = fixed.replace(am[0], am[1] + "href=" + encodeURIComponent(page));
        changed = true;
      }
    }
  }
  return changed ? fixed : target;
}

/** A frame fragment is browser-only and never reaches handleFetch.
    zl:mint still sees the original URL, so a verified sender can
    normalize the hCaptcha frame's host= there before route encoding.
    Reuse the query helper's identity checks; edit only the matched
    fragment value so unrelated query/hash bytes stay untouched. */
export function virtualHcaptchaFrameFragment(target: string, engineOrigin: string, initiator?: string): string {
  if (!initiator) return target;
  let u: URL;
  try { u = new URL(target); } catch { return target; }
  if (!/^https?:$/.test(u.protocol) || u.host !== "newassets.hcaptcha.com") return target;
  if (!u.pathname.startsWith("/captcha/") || !u.pathname.endsWith("/hcaptcha.html")) return target;
  const cut = target.indexOf("#");
  if (cut < 0) return target;
  const fragment = target.slice(cut);
  const m = /([#&])host=([^&]*)/.exec(fragment);
  if (!m || !m[2]) return target;
  const probe = u.origin + u.pathname + "?host=" + m[2];
  const fixed = virtualHcaptchaHost(probe, "", engineOrigin, initiator);
  if (fixed === probe) return target;
  const host = new URL(fixed).searchParams.get("host");
  if (!host) return target;
  return target.slice(0, cut) + fragment.replace(m[0], m[1] + "host=" + encodeURIComponent(host));
}

/** #120: challenge-widget frame URLs (reCAPTCHA, hCaptcha, Turnstile
    - the shapes whose FRAMES are the challenge UI a human solves).
    The google hosts are scoped to /recaptcha/ so ordinary
    google.com embeds (maps, players) keep routing through the
    engine; every path on challenges.cloudflare.com is a challenge
    surface. Script and XHR requests to these hosts are not frame
    navigations and route as before. */
export function isChallengeFrameUrl(target: string): boolean {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return false;
  const h = u.hostname;
  if (h === "www.google.com" || h === "www.recaptcha.net" || h === "recaptcha.net") {
    return u.pathname.startsWith("/recaptcha/");
  }
  return (
    h === "challenges.cloudflare.com" || h === "hcaptcha.com" || h === "newassets.hcaptcha.com"
  );
}

/** #451 follow-up: challenge-provider classification for non-frame
    traffic (the trace's request and response seams). Broader than
    isChallengeFrameUrl on purpose: the widget's ASSET loads (the
    recaptcha payload host) and verify exchanges are challenge stages
    without being challenge frames, while ordinary google/gstatic
    traffic stays out of the trace. */
export function challengeHostHint(target: string): CaptchaProvider | null {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const h = u.hostname;
  if (h === "www.google.com" || h === "www.recaptcha.net" || h === "recaptcha.net" || h === "www.gstatic.com") {
    return u.pathname.startsWith("/recaptcha/") ? "recaptcha" : null;
  }
  if (h === "challenges.cloudflare.com") return "turnstile";
  if (h === "hcaptcha.com" || h === "newassets.hcaptcha.com") return "hcaptcha";
  return null;
}

/** #451 follow-up: the browser-side verify exchange of a challenge
    provider (the answer a human submits). Only the human-answer
    endpoints count: challenge retrieval (anchor, reload, getcaptcha)
    is an ASSET_LOAD stage, and server-side siteverify calls never
    cross the engine (they ride the site's own backend). Detection
    and human solving only - the trace observes, it never solves. */
export function isCaptchaVerifyUrl(target: string): boolean {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return false;
  }
  const h = u.hostname;
  const p = u.pathname;
  if (h === "www.google.com" || h === "www.recaptcha.net" || h === "recaptcha.net") {
    return p.startsWith("/recaptcha/api2/userverify") || p.startsWith("/recaptcha/api/userverify");
  }
  return h === "hcaptcha.com" && p.startsWith("/checkcaptcha");
}

/** The virtual origin of the page that embedded a recaptcha frame:
    decode its engine-route referrer (keyed route or nav handle). */
function referrerOrigin(referrer: string, initiator?: string): string | null {
  /* #436: browser-owned client context survives no-referrer/origin-only
     policies and expired route tokens. Unknown context falls back to
     a verified route; a page-supplied origin claim is never used. */
  if (initiator) {
    try {
      const u = new URL(initiator);
      if (u.protocol === "https:" || u.protocol === "http:") return u.origin;
    } catch { /* malformed context falls through */ }
  }
  if (!referrer) return null;
  try {
    const refU = new URL(referrer, "https://zl.invalid/");
    let ref = decodePath(refU.pathname);
    if (!ref && refU.pathname.startsWith(NAVH + "/")) {
      /* #634: the same expired-handle context recovery the Referer
         seam got in #633: a page parked past NAVH_TTL_MS (or orphaned
         by a worker re-evaluation) keeps its MAC-verified handle, and
         every #112-class widget/auth seam reading the parent origin
         here lost it the moment the handle expired - the captured
         Outlook authorize fell through unwritten exactly here. The
         expired token still MAC-verifies (#385 trust), so the
         recovered origin stays token-bound. */
      ref =
        decodeNavHandlePath(refU.pathname.slice(NAVH.length + 1)) ??
        decodeNavHandlePath(refU.pathname.slice(NAVH.length + 1), {expired: true});
    }
    /* Injector phase 2: a query-shape referrer carries its token in
       the search; the path is the real destination path. */
    if (!ref && queryHandleToken(refU.search) !== null) {
      /* #634: the query-shape mirror of the arm above (the deployed
         sign-in commits on this shape). */
      ref =
        decodeQueryHandle(refU)?.destination ??
        decodeQueryHandle(refU, {expired: true})?.destination ??
        null;
    }
    /* #113: legacy /zl/ routes from cold starts or pre-#113 dists
       also fail decodePath when the prefix is not configured yet.
       decodeLegacyRoute recovers them at the escape seam. */
    if (!ref) {
      ref = decodeLegacyRoute(refU.pathname);
    }
    return ref ? new URL(ref).origin : null;
  } catch {
    return null;
  }
}

/* #565: the Disqus t_u=/t_i= rewrite needs the page's full virtual
   URL (origin + path + query), not just the origin: mirror the
   referrerOrigin decode chain and keep the destination. The
   initiator is the client's decoded current URL (ctx.currentUrl or
   decodeClientUrl of the client URL), so its href is already the
   page's virtual URL. */
function referrerPageUrl(referrer: string, initiator?: string): string | null {
  if (initiator) {
    try {
      const u = new URL(initiator);
      if (u.protocol === "https:" || u.protocol === "http:") return u.href;
    } catch { /* malformed context falls through */ }
  }
  if (!referrer) return null;
  try {
    const refU = new URL(referrer, "https://zl.invalid/");
    let ref = decodePath(refU.pathname);
    if (!ref && refU.pathname.startsWith(NAVH + "/")) {
      /* #144 split identity: the navh token carries the origin and
         the route carries the real path and query, so the page's
         full virtual URL is the decoded destination plus the route
         search. */
      /* #633: same expired-handle context recovery as the Referer
         seam - the widget page-URL params validate against real
         page data, which the MAC-verified token still names. */
      const nd =
        decodeNavHandlePath(refU.pathname.slice(NAVH.length + 1)) ??
        decodeNavHandlePath(refU.pathname.slice(NAVH.length + 1), {expired: true});
      if (nd) ref = nd + (refU.search || "");
    }
    if (!ref && queryHandleToken(refU.search) !== null) {
      /* #634: the query-shape mirror of the #633 expired recovery
         above (same class, same one-line arm, the Disqus seam). */
      ref =
        decodeQueryHandle(refU)?.destination ??
        decodeQueryHandle(refU, {expired: true})?.destination ??
        null;
    }
    if (!ref) {
      ref = decodeLegacyRoute(refU.pathname);
    }
    return ref ?? null;
  } catch {
    return null;
  }
}

/** Percent-decode a query value without form '+' semantics: the co=
    payload is base64 and '+' inside it is data, not a space. */
function percentDecode(s: string): string {
  try {
    return decodeURIComponent(s.replace(/%(?![0-9A-Fa-f]{2})/g, "%25"));
  } catch {
    return s;
  }
}

/* #158/#159 made visible (2026-10-14 report): the script-body mask is
   a stopgap for URL-resolution misses; every masked response is a
   broken module in disguise. Pure decision + counter so the
   regression harness can prove the zero-mask shapes and the
   diagnostics name the real wrong-URL cases (requested path,
   referrer, resolved route) instead of hiding them. */
export function needsScriptBodyMask(dest: string, destination: string, contentType: string): boolean {
  if (dest !== "script" && !isWorkerDestination(destination)) return false;
  return contentType.includes("text/html") || contentType.includes("text/css");
}

export function maskedScriptResponse(status: number, contentType: string): Response {
  return new Response(
    "/* upstream " + status + " " + (contentType.split(";")[0] || "non-JS") + " */",
    {
      status,
      headers: { "content-type": "application/javascript; charset=utf-8" },
    },
  );
}

let maskedScriptResponses = 0;
export function maskedScriptCount(): number {
  return maskedScriptResponses;
}

export function recordMaskedScript(requested: string, referrer: string, route: string): void {
  maskedScriptResponses++;
  DIAG.emit({
    category: "REWRITE",
    severity: "warning",
    message: "masked non-JS body served to a script destination (wrong-URL class; every one counted)",
    url: requested,
    technicalReason: "referrer=" + referrer + " resolved-route=" + route,
  });
}

/** Per-request header surgery: drop hop-by-hop + engine-origin leaks,
    restore the real destination as Referer. */
/* #194: a cross-origin redirect hop recomputes what may travel:
   the page-minted Referer and every header injected for the previous
   host by rules, interception or plugins stay behind. Deliberately
   strict: the page's Referrer-Policy is not captured here, so the
   Referer drops entirely instead of degrading to the origin - it
   never leaks more than the strictest policy would. */
export function stripCrossOriginHopHeaders(sendHeaders: Headers, injectedKeys: Iterable<string>): void {
  sendHeaders.delete("referer");
  for (const k of injectedKeys) sendHeaders.delete(k);
}

export function forwardedHeaders(req: Request, target: string, initiator?: string, mainSurface = false): Headers {
  const out = new Headers();
  /* Sec-Fetch headers are never copied: the SW-visible values
     describe the engine iframe's fetch, not the virtual page's
     request (and are absent on browsers that hide them, #40).
     They are rebuilt below from the virtual facts. */
  const skip = new Set([
    "host",
    "connection",
    /* Hop-by-hop headers (RFC 7230 6.1) never travel upstream. The
       physical browser attaches h2c upgrade tokens ("Upgrade: h2c",
       "HTTP2-Settings", and a Connection header naming them) to
       engine-origin navigations; replaying them upstream broke strict
       origins (a Node server with an upgrade listener reads the replay
       as a protocol upgrade, destroys the socket, and the page dies as
       an empty-reply 502 - reproduced end to end by the #525
       computed-sink suite fixture). */
    "upgrade",
    "http2-settings",
    "keep-alive",
    "proxy-connection",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "referer",
    "origin",
    "cookie",
    /* Internal API attribution is consumed here and never reaches origin servers. */
    "x-zl-i",
    "sec-fetch-site",
    "sec-fetch-mode",
    "sec-fetch-dest",
    "sec-fetch-user",
    "upgrade-insecure-requests",
    /* The engine-observed physical value is never forwarded; a
       persona of Chrome 133 or newer gets Sec-Fetch-Storage-Access
       synthesized below from the persona claim instead. */
    "sec-fetch-storage-access",
    /* Proxy-injected hop headers (#160): the reverse proxy in front
       of the SW origin adds x-forwarded-* to the inbound request;
       copying them upstream is a proxy tell no real browser sends. */
    ...PROXY_INJECTED_HEADERS,
  ]);
  /* RFC 7230 6.1: every header the request's own Connection header names
     is hop-by-hop for this hop too; the set above covers the tokens
     observed in the wild, this covers whatever a browser or embedder
     invents next. */
  const connHeader = req.headers.get("connection");
  if (connHeader) {
    for (const tok of connHeader.split(",")) {
      const name = tok.trim().toLowerCase();
      if (name) skip.add(name);
    }
  }
  for (const [k, v] of req.headers) {
    if (!skip.has(k.toLowerCase())) out.set(k, v);
  }
  if (req.referrer) {
    const refU = new URL(req.referrer, self.location.origin);
    /* Mirror routes carry the page query in the route URL's search
       (b64u encodes it inside the tail); the Referer must match what
       direct browsing sends (issue #20). */
    let ref = decodePath(refU.pathname);
    let queryReferrer = false;
    /* #425: the navguard popup marker (/__zl_nav__/<b64u of the full
       destination>) is an engine route decodeClientUrl resolves, but a
       page parked on the marker (pane navigations keep the in-place
       marker serve) sends it as the referrer - decode it here too, or
       every subresource goes upstream Referer-less and the sign-in RPC
       class answers with the generic rejection. The marker URL's own
       search unions below via mergeRouteSearch, the same contract
       markerPathDest applies. Fail closed on garbage or non-http(s). */
    if (!ref && refU.pathname.startsWith(NAV + "/")) {
      const mbytes = b64uDecode(refU.pathname.slice(NAV.length + 1).split(/[?#]/)[0]);
      if (mbytes) {
        try {
          /* fatal: a tampered tail that lossy-decodes to a
             replacement-char string must fail closed here - a
             non-ByteString value would throw at Headers.set below. */
          const d = new TextDecoder("utf-8", { fatal: true }).decode(mbytes);
          if (/^https?:\/\//.test(d)) ref = d;
        } catch {
          /* not strict UTF-8: not a marker payload */
        }
      }
    }
    /* #112: a nav-handle document keeps the real destination inside
       its keyed token, so decodePath fails on the navh route and
       every subresource from that page lost the Referer upstream.
       The reCAPTCHA anchor on google's /sorry validates the site key
       against exactly that header and answers "Invalid domain for
       site key" when it is missing. Decode the handle with the same
       key that minted it. ponytail: the navh TTL still applies, so a
       page on a navh route past its window degrades to an omitted
       Referer again. */
    if (!ref && refU.pathname.startsWith(NAVH + "/")) {
      /* #144: the handle route carries the real path after the token
         (the real query is the route search, appended below), so the
         Referer is the full upstream page URL. */
      ref = decodeNavHandlePath(refU.pathname.slice(NAVH.length + 1));
      /* #633: a page parked past NAVH_TTL_MS keeps its MAC-verified
         handle; committed navigation still expires honestly, but the
         Referer is derived context (the #385 trust), so it recovers
         from the expired token instead of going Referer-less
         upstream - the class the sign-in identifier RPC answers
         with a generic rejection. */
      if (ref === null)
        ref = decodeNavHandlePath(refU.pathname.slice(NAVH.length + 1), {expired: true});
    }
    /* Injector phase 2: a query-shape referrer carries its token in
       the search; the path is the real destination path. */
    if (!ref && queryHandleToken(refU.search) !== null) {
      ref = decodeQueryHandle(refU)?.destination ?? null;
      queryReferrer = ref !== null;
      /* #633: the query-shape mirror of the expired recovery above.
         The deployed sign-in commits on the query shape (?zlNavh=),
         so a page held past NAVH_TTL_MS - or orphaned by a worker
         re-evaluation - loses the Referer exactly like the path
         shape. The expired token still MAC-verifies (#385 trust):
         recover the origin, keep the cleaned search. */
      if (ref === null) {
        ref = decodeQueryHandle(refU, {expired: true})?.destination ?? null;
        queryReferrer = ref !== null;
      }
    }
    /* #113: legacy /zl/ routes from cold starts or pre-#113 dists
       also fail decodePath when the prefix is not configured yet.
       decodeLegacyRoute recovers them at the escape seam. */
    if (!ref) {
      ref = decodeLegacyRoute(refU.pathname);
    }
    /* #435: query decoding already removed the verified engine
       component. Never reattach the physical zlNavh search. */
    if (ref) out.set("referer", queryReferrer ? ref : mergeRouteSearch(ref, refU.search));
    /* #127: a page with an origin-only referrer policy (google.com
       serves one) sends the engine ORIGIN root as Referer, which no
       route decode recovers, so every subresource from that page
       lost the Referer upstream - and google's reCAPTCHA anchor on
       /sorry validates the site key against exactly this header. The
       browser already told us the policy stripped the referrer to
       the origin; the virtual equivalent is the controlling page's
       origin. Restore it. The Scout-report warning (2026-10-06)
       stays for the case where even the initiator is unknown:
       sending the raw engine route would leak the proxy origin
       upstream, so the header stays omitted there - but the event is
       recorded instead of being swallowed. */
    else {
      const refererFallback = virtualRefererFallback(initiator);
      if (refererFallback) out.set("referer", refererFallback);
      else
        DIAG.emit({
          category: "TRANSPORT",
          severity: "warning",
          message: "engine-route referrer did not decode; Referer omitted",
          url: req.referrer,
        });
    }
  }
  /* Issue #23: the virtual origin. Every request the page makes is
     same-origin on the engine side, so the browser Origin and
     Sec-Fetch-Site carry engine facts upstream sites never issued;
     strict-origin checks reject those POSTs (chatgpt.com). Recompute
     both from the virtual initiator; unknown initiator sends none. */
  const vo = virtualOriginHeaders(initiator, target, req.method, req.mode);
  if (vo.origin) out.set("origin", vo.origin);
  const sf = secFetchHeaders(initiator, target, req.method, req.mode, req.destination, mainSurface);
  if (sf.site) out.set("sec-fetch-site", sf.site);
  if (sf.mode) out.set("sec-fetch-mode", sf.mode);
  if (sf.dest) out.set("sec-fetch-dest", sf.dest);
  if (sf.user) out.set("sec-fetch-user", sf.user);
  if (sf.upgradeInsecureRequests) out.set("upgrade-insecure-requests", "1");
  /* Wave-4 wire parity: the SW-visible request never carries
     Accept-Encoding (the browser's network layer adds it after the
     worker), so a real Chromium's wire always has it - synthesize the
     Chrome value when the page did not send one. Same for priority:
     "u=0, i" on documents, "u=1, i" on XHR/fetch (the batchexecute
     shape); other subresource classes keep whatever the page sent. */
  /* #824: rewrite-required destinations (documents, stylesheets,
     script/worker bodies) ask for identity upstream so the SW never
     pays inflate-to-rewrite on the hot thread; the rewriter sees the
     same decoded bytes either way. NativeTransit resources (images,
     media, fonts, fetch/XHR data) keep the compressed wire default. */
  if (rewriteRequiredDest(req.destination)) out.set("accept-encoding", "identity");
  else if (!out.has("accept-encoding")) out.set("accept-encoding", "br, gzip, deflate");
  if (!out.has("priority")) {
    if (req.mode === "navigate") out.set("priority", "u=0, i");
    else if (req.mode === "cors") out.set("priority", "u=1, i");
  }
  /* No Accept-Language default: forward only what the physical request
     or an armed fingerprint profile actually carries, matching direct
     Chrome (a build with no locale sends none). */
  /* 1.8 Telluride: while a profile is active, the wire surface must
     match the document surface, so its UA and languages win over
     whatever the page sent. */
  const profile = getFpProfile();
  if (profile) out.set("accept-language", acceptLanguageValue(profile.languages));
  if (profile && profile.matchUserAgent !== false) {
    out.set("user-agent", profile.userAgent);
    /* The navigation Accept must match the CLAIMED major, not the
       physical browser's: a Chrome 124 persona carrying image/jxl
       (a Chrome 155+ format) contradicts its own UA. */
    if (req.mode === "navigate") {
      const navAccept = navigationAccept(profile.userAgent);
      if (navAccept) out.set("accept", navAccept);
    }
    /* Storage Access Headers ship in Chrome 133: a persona of that
       major or newer must carry Sec-Fetch-Storage-Access on exactly
       the requests a real one sends it on (cross-site, credentials
       include). The persona claim is "none": a proxied page has no
       unpartitioned storage access to the target origin. */
    const personaMajor = /(?:Chrome|Chromium)\/(\d+)/.exec(profile.userAgent);
    if (
      req.credentials === "include" &&
      out.get("sec-fetch-site") === "cross-site" &&
      personaMajor &&
      parseInt(personaMajor[1], 10) >= 133
    ) {
      out.set("sec-fetch-storage-access", "none");
    }
  }
  return out;
}




