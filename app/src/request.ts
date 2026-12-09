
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

import { CAPTCHA_TRACE, outcomeOf, type CaptchaProvider } from "./captcha-trace";

import { adoptResponse } from "./downloads";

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

import { bodyCaptureEnabled, coiEnabled, destUpgraded, getFpProfile, getFpWorkerScript, httpExemptAdd, httpExemptHas, isHttpsUpgrade, navHandlesEnabled, adaptiveTransitEnabled, pushDocCookieView, queryRoutesEnabled, reloadBypassArmed, recordRealmOrigin, setAdaptiveTransit, setCoi, setHttpsUpgrade, setNavHandles, setQueryRoutes, setReloadBypass, setRouteKey, siteDisabled, replayBodyCapBytes, siteProfileFor, spoolUploadsEnabled, setStrictOpacity, strictOpacityEnabled, VCTX, armVctxPending, awaitVctxPending, settleVctxPending, VCTX_PENDING_BUDGET_MS, ZEOLITE_BASE_VERSION, ZEOLITE_VERSION } from "./swstate";
import { newSriRegistry, SRI_VERIFY_BYTE_CAP, sriBlockedResponse, sriClearClient, sriExpectation, sriNote, sriVerifyBytes } from "./sri";
import { newImportmapRegistry, importmapNote, importmapReset, resolveBareImportFor, pageKeyOf } from "./importmaps";


const SRI = newSriRegistry();

const CSPREG = newCspRegistry();

const MAPS = newImportmapRegistry();
import { classifyServeFailure, literalPassDemotion, noteDemotionServed, recordBodyPassFailure, recordJsServeOutcome, recordServeFailure } from "./adaptive-evidence";
import { spoolBody, spoolFromReader, SpoolHandle, SpoolUnavailableError } from "./bodyspool";

import { CS_ROUTE, EXT_ROUTE, WEBNAV, WEBREQ, wrTabFor, wrType, extensions, resolveContentScripts, rootedPageGrant, serveExtensionAsset, serveRootedExtPage, DNR, HISTORY } from "./extensions";


declare const self: ServiceWorkerGlobalScope;


let engineReady: Promise<void> | null = null;
let coldStartTimingRecorded = false;

export function initEngine(ready: Promise<void>): void {
  engineReady = ready;
}



const MAX_REDIRECT_HOPS = 10;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const DNR_REDIRECT_HOPS = 5;

const NAV_TTFB_DEADLINE_MS = 30_000;


const PRE_DEADLINE_BOUND_MS = 1_500;


const PRUNE_DEAD_CTX_BUDGET_MS = 150;


const VOUCH_SURFACE_BUDGET_MS = 150;


const BODY_STALL_DEADLINE_MS = 20_000;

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
  
  const raw = (resp as Response & { rawHeaders?: Array<[string, string]> }).rawHeaders;
  if (Array.isArray(raw)) {
    (out as Response & { rawHeaders?: Array<[string, string]> }).rawHeaders = raw;
  }
  return out;
}


const MIDBODY_RETRY_BACKOFF_MS = 500;
const MIDBODY_RETRY_JITTER_MS = 500;


export function midbodyBackoffMsFor(traceId: string): number {
  let h = 0;
  for (let i = 0; i < traceId.length; i++) h = (h * 31 + traceId.charCodeAt(i)) >>> 0;
  return MIDBODY_RETRY_BACKOFF_MS + (h % MIDBODY_RETRY_JITTER_MS);
}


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
      throw err; 
    }
    if (second.status !== resp.status) throw err;
    try {
      return await boundedBody(second.body);
    } catch {
      throw err;
    }
  }
}

const LARGE_BODY_BYTES = 200 * 1024;
const LARGE_BODY_CONCURRENCY = 2;
const LARGE_BODY_WAIT_BUDGET_MS = 6_000;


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


export async function withLargeBodyGate<T>(resp: Response, read: () => Promise<T>): Promise<T> {
  const release = await largeBodyGate.acquire(contentLengthOf(resp));
  try {
    return await read();
  } finally {
    release();
  }
}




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





const ZL_PAGES = "zeolite-pages-v2";
const ZL_PAGE_INDEX = "zeolite-pages-index-v1";

const ZL_PAGES_PRE_CLIENT_ISOLATION = "zeolite-pages-v1";
let legacyPageCacheCleanup: Promise<void> | null = null;

function discardLegacyPageCache(): Promise<void> {
  
  legacyPageCacheCleanup ??= Promise.resolve()
    .then(() => caches?.delete?.(ZL_PAGES_PRE_CLIENT_ISOLATION))
    .then(() => undefined)
    .catch(() => undefined);
  return legacyPageCacheCleanup;
}
const ZL_CACHED_AT = "x-zl-cached-at";
const ZL_PAGE_BYTES = "x-zl-page-bytes";

const ZL_FINAL_URL = "x-zl-final-url";

const ZL_VARY = "x-zl-vary";
const ZL_VARY_VALUES = "x-zl-vary-values";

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

const ZL_ASSETS = "zeolite-assets-v1";
const ZL_ASSET_INDEX = "zeolite-assets-index-v1";

const ZL_ASSET_LIMIT = 2048;
const ZL_ASSET_TOTAL_MAX = 256 * 1024 * 1024;
const ZL_ASSET_STORE_MAX = 8 * 1024 * 1024;
type ZlBucket = { cache: string; index: string; limit: number; totalMax: number; storeMax: number; ttlCap: number };

export const PAGE_BUCKET: ZlBucket = { cache: ZL_PAGES, index: ZL_PAGE_INDEX, limit: ZL_PAGE_LIMIT, totalMax: ZL_PAGE_TOTAL_MAX, storeMax: ZL_PAGE_STORE_MAX, ttlCap: 24 * 60 * 60 * 1000 };
export const ASSET_BUCKET: ZlBucket = { cache: ZL_ASSETS, index: ZL_ASSET_INDEX, limit: ZL_ASSET_LIMIT, totalMax: ZL_ASSET_TOTAL_MAX, storeMax: ZL_ASSET_STORE_MAX, ttlCap: 7 * 24 * 60 * 60 * 1000 };

const ZL_CLIENT_SHARE = 4;

function cacheBucketFor(req: Request): ZlBucket {
  return req.mode === "navigate" ? PAGE_BUCKET : ASSET_BUCKET;
}

/* ---- Cache generation (#730 lane hardening) --------------------- */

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
    
  }
}

type PageCacheUsage = { bytes: number; lastUsed: number; client?: string };
const pageCacheUsage = new Map<string, PageCacheUsage>();
let pageCacheReservedBytes = 0;
let pageCacheMutation: Promise<void> = Promise.resolve();

const staleRefreshInFlight = new Map<string, Promise<void>>();

export function cacheTtl(headers: Headers, capMs = 24 * 60 * 60 * 1000): number {
  const cc = (headers.get("cache-control") ?? "").toLowerCase();
  
  if (/\bno-store\b|\bno-cache\b/.test(cc)) return 0;
  const m = /(?:^|[,\s])max-age=(\d+)/.exec(cc);
  if (m) return Math.min(Number(m[1]) * 1000, capMs);
  return ZL_DEFAULT_TTL;
}



export function varyFields(headers: Headers): string[] {
  return (headers.get("vary") ?? "")
    .split(",")
    .map((f) => f.trim().toLowerCase())
    .filter((f) => f !== "");
}


export function storeVaryMeta(h: Headers, fields: string[], reqHeaders: Headers): void {
  if (!fields.length) return;
  h.set(ZL_VARY, fields.join(","));
  h.set(ZL_VARY_VALUES, JSON.stringify(fields.map((f) => reqHeaders.get(f))));
}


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
  
  if (/\bno-store\b/.test(cc)) return false;
  if (/\bprivate\b/.test(cc)) return false;
  
  if (varyFields(headers).includes("*")) return false;
  return true;
}

function storedVaryFields(headers?: Headers): string[] {
  return (headers?.get(ZL_VARY) ?? "").split(",").map((field) => field.trim().toLowerCase()).filter(Boolean);
}

function pageCacheIdentity(req: Request, fields: string[], bk: ZlBucket): string {
  
  return JSON.stringify([bk.cache, req.url, fields, fields.map((field) => req.headers.get(field))]);
}

function withPageCacheMutation<T>(work: () => Promise<T>): Promise<T> {
  const next = pageCacheMutation.then(work);
  pageCacheMutation = next.then(() => undefined, () => undefined);
  return next;
}

async function pageCacheIndex(pageCache: Cache, indexName = ZL_PAGE_INDEX): Promise<Cache | null> {
  try {
    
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
  
  pageCacheUsage.set(pageCacheIdentity(req, fields, bk), usage);
  if (!index) return;
  const headers = new Headers({ "content-type": "application/json" });
  if (fields.length) headers.set("vary", fields.join(", "));
  try {
    await index.put(req, new Response(JSON.stringify(usage), { headers }));
  } catch {
    
  }
}

async function pageCacheUsageFor(req: Request, cache: Cache, index: Cache | null, bk: ZlBucket, knownEntry?: Response): Promise<{ identity: string; fields: string[]; usage: PageCacheUsage }> {
  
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
  
  if (!varyMatches(hit.headers, req.headers)) return null;
  touchPageCache(req, hit, cache, bk);
  const at = Number(hit.headers.get(ZL_CACHED_AT) ?? 0);
  const ttl = cacheTtl(hit.headers, bk.ttlCap);
  
  const cc = (hit.headers.get("cache-control") ?? "").toLowerCase();
  if (/\bno-store\b/.test(cc)) return null;
  const rangeHeader = req.headers.get("range");
  
  if (/\bno-cache\b/.test(cc)) {
    if (rangeHeader) return null;
    
    if (cacheRefreshSkipsEntry(req, hit)) {
      const index = await pageCacheIndex(cache, bk.index);
      await deletePageCacheEntry(req, cache, index, pageCacheIdentity(req, storedVaryFields(hit.headers), bk));
      return null;
    }
    return await revalidateBeforeUse(req, hit, context);
  }
  if (!ttl) return null;
  if (Date.now() - at >= ttl) {
    
    const refreshKey = JSON.stringify([req.url, context.clientId ?? "", req.credentials, context.initiator ?? ""]);
    let refresh = staleRefreshInFlight.get(refreshKey);
    if (!refresh) {
      refresh = (async () => {
        try {
          
          
          const jsServe = cacheRefreshSkipsEntry(req, hit);
          if (jsServe) {
            const index = await pageCacheIndex(cache, bk.index);
            await deletePageCacheEntry(req, cache, index, pageCacheIdentity(req, storedVaryFields(hit.headers), bk));
          } else {
            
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
      
      void refresh.then(() => staleRefreshInFlight.delete(refreshKey));
    }
    keepAlive(refresh);
  }
  
  
  if (rangeHeader) {
    if (isHtml(hit) || isCss(hit) || isJs(hit, req.destination)) return null;
    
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


export async function rangeFromEntry(hit: Response, rangeHeader: string): Promise<Response | null> {
  
  if (hit.headers.get("content-encoding")) return null;
  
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
    
    headers.delete("content-length");
    return new Response(null, { status: 416, headers });
  }
  const slice = new Uint8Array(body.subarray(plan.start, plan.end + 1));
  headers.set("content-range", `bytes ${plan.start}-${plan.end}/${body.byteLength}`);
  headers.set("content-length", String(slice.byteLength));
  headers.set("accept-ranges", "bytes");
  return new Response(slice, { status: 206, headers });
}


let pageCacheTrimWarned = false;
let pageCacheStoreWarned = false;

let pageCacheDisabled = false;


function requestHasCredentials(req: Request, dest: string, clientId?: string): boolean {
  if (clientId && jarProfileState(clientId) !== "default") return true;
  if (req.headers.has("authorization")) return true;
  return !!cookieHeaderFor(dest, { clientId });
}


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


export function virtualizeCommittedPathInSearch(dest: string, committedUrl?: string, virtualDest?: string): string {
  if (!committedUrl || !virtualDest) return dest;
  let iu: URL;
  try { iu = new URL(committedUrl); } catch {
    try { iu = new URL(committedUrl, self.location.origin); } catch { return dest; }
  }
  const committed = iu.pathname;
  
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


export function cacheRewriteBase(hit: Response, target: string): string {
  return hit.headers.get(ZL_FINAL_URL) ?? target;
}


export async function pageCacheStore(
  req: Request,
  resp: Response,
  keepView = false,
  finalUrl?: string,
  clientId?: string,
): Promise<Response | null> {
  const bk = cacheBucketFor(req);
  
  if (pageCacheDisabled) return null;
  
  
  if (!cacheStorable(resp.headers) || resp.status !== 200) return null;
  
  {
    const su = new URL(req.url);
    let sroute = decodePath(su.pathname);
    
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


export function surfaceNotModified(h: Headers): Response {
  
  const out = stripInternalHeaders(h);
  out.set("x-zl-not-modified", "1");
  return new Response(null, { status: 200, headers: out });
}





const replayBodyCap = (): number => replayBodyCapBytes();


const RELAY_RE_REGISTER_MS = 3_000;


let replayCapTripCount = 0;
export function replayCapTrips(): number {
  return replayCapTripCount;
}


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
  
  const hopSpoolable = opts.spoolAuthorized === true && opts.hopReplay === true;
  const relaySpoolable = opts.spoolAuthorized === true && opts.relayFilePossible === true;
  const trySpool = async (eligible: boolean): Promise<SpoolHandle | null> => {
    if (!eligible) return null;
    try {
      return await spoolBody(body as ReadableStream<Uint8Array>);
    } catch (err) {
      if (err instanceof SpoolUnavailableError) {
        
        DIAG.emit({
          category: "TRANSPORT",
          severity: "warning",
          message: "replay spool unavailable; keeping the documented one-shot streaming for this body",
        });
        return null;
      }
      
      throw err;
    }
  };
  const clRaw = init.headers?.get("content-length") ?? "";
  if (/^\d+$/.test(clRaw)) {
    if (Number(clRaw) > replayBodyCap()) {
      
      const spool = await trySpool(hopSpoolable || relaySpoolable);
      if (spool) {
        
        init.headers.set("content-length", String(spool.bytes));
        return { ...init, body: spool.file, spool };
      }
      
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
  
  const reader = (body as ReadableStream<Uint8Array>).getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > replayBodyCap()) {
      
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
      
      void entry.done.then(
        () => { if (inflight.get(key) === entry) inflight.delete(key); },
        () => { if (inflight.get(key) === entry) inflight.delete(key); },
      );
    }
    const e = entry;
    const myIndex = e.count++;
    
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
  
  isolated = false,
): Promise<Response> {
  if (init.signal?.aborted) {
    throw init.signal.reason ?? new DOMException("request aborted", "AbortError");
  }
  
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
  
  const rule = transportMatch(policy, dest, rtype);
  
  
  if (rule && rule.route === "relay" && !relayAvailable()) {
    await requestRelayReRegister(RELAY_RE_REGISTER_MS, traceId, dest);
  }
  const relayPossible = !!rule && rule.route === "relay" && relayAvailable();
  
  const wispPossible = !!rule && rule.route === "wisp" && altConfigured();
  
  init = await replayableInit(init, {
    relayPossible: relayPossible || wispPossible,
    relayFilePossible: relayPossible,
    spoolAuthorized: spoolUploadsEnabled(),
  });
  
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
    
    const priority: "high" | "normal" =
      rtype === "document" || rtype === "script" || rtype === "style" ? "high" : "normal";
    return wispTransport.fetch(dest, init, traceId, { isolated, priority });
  } finally {
    if (reqSpool) void reqSpool.release().catch(() => {});
  }
}


export function recoveryUpstream(
  policy: CompiledPolicy,
  rtype: ResourceType,
  traceId: string,
): FlatFetch {
  return (u, init) => upstreamFetch(u, init, policy, rtype, traceId);
}


export function ghosteryListFetch(dest: string, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  const method = init?.method ?? "GET";
  return loadPolicy().then((policy) =>
    upstreamFetch(dest, { method, headers }, policy, "fetch", DIAG.trace(), true),
  );
}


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


guestWireClients(() =>
  [...VCTX.values()].map((c) => ({ id: c.id, url: c.currentUrl, kind: c.clientKind ?? "window" })),
);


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


export async function pageCacheClear(): Promise<void> {
  try {
    await discardLegacyPageCache();
    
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
  
  const u = new URL(req.url);
  let route = decodePath(u.pathname);
  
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
  
  for (let hop = 0; ; hop++) {
    const headers = new Headers();
    
    const jarCookie = eligible(dest) ? cookieHeaderFor(dest, context) : null;
    if (jarCookie) headers.set("cookie", jarCookie);
    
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
      
      if (resp.body) void resp.body.cancel().catch(() => {});
      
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
    
  }
}


async function revalidateBeforeUse(req: Request, hit: Response, context: CookieRequestContext): Promise<Response | null> {
  try {
    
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


export const REQUEST_INITIATOR_HEADER = "x-zl-i";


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


export function extensionRequestHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, name) => {
    if (name.toLowerCase() !== REQUEST_INITIATOR_HEADER) out[name] = value;
  });
  return out;
}


export function reqDest(req: Request): string {
  if (req.destination) return req.destination;
  return (req.headers.get("sec-fetch-dest") ?? "").toLowerCase() || "empty";
}


export function classifyRtype(destHeader: string, contentType: string): string {
  const d = destHeader.toLowerCase();
  const ct = contentType.toLowerCase();
  if (d === "document") return "DOCUMENT";
  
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


export function csInjectUrls(target: string, req: Request, parentUrl?: string): string[] {
  const exts = extensions.list();
  if (exts.length === 0) return [];
  const dest = reqDest(req);
  let subframe = dest === "iframe" || dest === "object";
  
  if (subframe && parentUrl) {
    try {
      const pu = new URL(parentUrl);
      const hostParent =
        pu.protocol !== "about:" &&
        !pu.pathname.startsWith(NAVH + "/") &&
        !isEnginePath(pu.pathname) &&
        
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


const ZL_ROUTE_CACHE = "zeolite-route-v1";

const routeKeyUrl = () => new URL("route-config.kdl", self.registration.scope).href;

const routeKeyUrlLegacy = () => new URL("route-config.json", self.registration.scope).href;
const routeRestore: Promise<void> = (async () => {
  try {
    const cache = await caches.open(ZL_ROUTE_CACHE);
    const hit = await cache.match(routeKeyUrl());
    if (hit) {
      
      const [node] = parseKdl(await hit.text());
      if (node && node.name === "route-config") {
        
        if (
          !setScheme(
            typeof node.props.prefix === "string" ? node.props.prefix : "/j/",
          )
        ) {
          setScheme("/j/");
        }
        if (typeof node.props["https-upgrade"] === "boolean") setHttpsUpgrade(node.props["https-upgrade"]);
        if (typeof node.props["nav-handles"] === "boolean") setNavHandles(node.props["nav-handles"]);
        
        if (typeof node.props["query-routes"] === "boolean") setQueryRoutes(node.props["query-routes"]);
        
        if (typeof node.props["adaptive-transit"] === "boolean") setAdaptiveTransit(node.props["adaptive-transit"]);
        
        if (typeof node.props["strict-opacity"] === "boolean") setStrictOpacity(node.props["strict-opacity"]);
        
        if (typeof node.props["coi"] === "boolean") setCoi(node.props["coi"]);
        
        if (typeof node.props["wisp-endpoint"] === "string") altRegister(node.props["wisp-endpoint"]);
        
        if (typeof node.props["wisp-primary"] === "string") {
          const p = normalizeWispUrl(node.props["wisp-primary"]);
          if (p) setPrimaryWispOverride(p);
        }
      }
    } else {
      const legacy = await cache.match(routeKeyUrlLegacy());
      if (legacy) {
        const cfg = (await legacy.json()) as { prefix?: string; httpsUpgrade?: boolean; navHandles?: boolean };
        
        if (!setScheme(cfg.prefix ?? "/j/")) setScheme("/j/");
        if (typeof cfg.httpsUpgrade === "boolean") setHttpsUpgrade(cfg.httpsUpgrade);
        if (typeof cfg.navHandles === "boolean") setNavHandles(cfg.navHandles);
      }
    }
  } catch {
    /* storage unavailable: defaults stay until the next zl:config */
  }
  
  try {
    let history = await loadRouteHistory();
    if (history === null) {
      
      await new Promise((r) => setTimeout(r, 150));
      history = await loadRouteHistory();
    }
    if (history === null) {
      
      return;
    }
    if (history.length === 0) {
      const fresh = crypto.getRandomValues(new Uint8Array(16));
      await saveRouteKey(fresh);
      
      history = (await loadRouteHistory()) ?? [fresh];
    }
    setRouteKey(b64uEncode(history[0]!));
    setRouteKeys(history.map(b64uEncode));
  } catch {
    /* storage unavailable: keyed codec stays off */
  }
})();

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



export function challengeReanchorUrl(fixed: string, rootBinding?: string): string | null {
  let d: string | null = null;
  try {
    const raw = new URL(fixed).searchParams.get("redir");
    if (raw && /^https?:\/\//i.test(raw)) d = new URL(raw).href;
  } catch {
    return null;
  }
  if (!d) return null;
  
  const ns = queryRoutesEnabled() ? buildNavSetUrl(d, NAVH_TTL_MS, rootBinding) : null;
  if (ns) return ns.url;
  const h = buildNavHandleUrl(d, NAVH_TTL_MS, rootBinding);
  if (h) return h;
  return encodeDest(d);
}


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


export function navpResolve(pathname: string, engineOrigin?: string, baseFallback?: string | null, effectiveBase?: string | null, parentSearch?: string | null): string | null {
  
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
      
      base = decodeClientUrl(
        new URL(parent + (parentSearch === undefined ? "" : parentSearch ?? ""), "https://engine.invalid"),
      );
    } catch {
      base = null;
    }
    
    if (!base && parent.startsWith(NAVH + "/")) {
      base =
        decodeExpiredNavHandle(parent.slice(NAVH.length + 1).split("/")[0])
          ?.destination ?? null;
    }
  }
  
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
    
    rel = decodeURIComponent((after.startsWith("/") ? after.slice(1) : after).split(/[?#]/)[0]);
  } catch {
    return null;
  }
  
  if (rel.startsWith(currentPrefix())) {
    const r = decodePath(rel) ?? recoverPath(rel);
    if (r && (r.startsWith("http://") || r.startsWith("https://"))) return r;
  }
  try {
    
    const dest = new URL(rel, effectiveBase ?? base);
    
    if (eo && dest.origin === eo && (dest.protocol === "https:" || dest.protocol === "http:")) {
      const re = new URL(dest.pathname + dest.search, base);
      return re.protocol === "https:" || re.protocol === "http:" ? re.href : null;
    }
    return dest.protocol === "https:" || dest.protocol === "http:" ? dest.href : null;
  } catch {
    return null;
  }
}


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
  
  await Promise.all(puts);
  return new Response(null, {
    status: 302,
    headers: { location: tailUrl.pathname + tailUrl.search + tailUrl.hash },
  });
}


function navCommitLocation(dest: string, rootClientId?: string): string | null {
  const ns = buildNavSetUrl(dest, NAVH_TTL_MS, rootClientId);
  return ns ? ns.url : null;
}

export function navhCleanFromPrel(pathname: string, dest: string): string | null {
  const cut = pathname.indexOf(NAVP);
  if (cut < 0) return null;
  const parent = pathname.slice(0, cut);
  
  const token = parent.startsWith(NAVH + "/")
    ? parent.slice(NAVH.length + 1).split("/")[0] || null
    : null;
  let u: URL;
  try {
    u = new URL(dest);
  } catch {
    return null;
  }
  
  
  if (queryRoutesEnabled()) {
    const ns = navCommitLocation(
      dest,
      token ? decodeNavHandleRoot(token) ?? undefined : undefined,
    );
    if (ns !== null) return ns;
  }

  
  const fresh = encodeNavHandle(
    dest,
    NAVH_TTL_MS,
    token ? decodeNavHandleRoot(token) ?? undefined : undefined,
  );
  const use = fresh ?? token;
  
  if (!use) return null;
    
  const path =
    u.pathname === "/"
      ? ""
      : u.pathname.replace(/^\/(\/+)/, (_s: string, run: string) => "/" + "%2F".repeat(run.length));
  
  return NAVH + "/" + use + path + u.search + u.hash;
}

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
    
    return undefined;
  }
  if (!client || !client.url) return undefined;
  
  let surface = false;
  try {
    surface = handleRouteShaped(new URL(client.url));
  } catch {
    surface = false;
  }
  
  const subframe = (client as unknown as { frameType?: string }).frameType === "nested";
  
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
  
  let viaNavStore = false;
  if (!ctx) {
    try {
      const cu = new URL(client.url);
      const rec = await navGet(clientId, cu);
      const committed = rec ? decodeCommittedHandle(cu, rec.token) : null;
      if (committed) {
        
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


async function fallbackRealmDest(
  clientId: string | undefined,
  url: URL,
  method: string,
): Promise<string | null> {
  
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
    
    const last = unambiguousWindowContext(VCTX);
    if (!last) return null;
    const dest = new URL(url.pathname + url.search, last.currentUrl).href;
    if (!/^https?:$/.test(new URL(dest).protocol)) return null;
    return dest;
  } catch {
    return null;
  }
}

const errDetail = (err: unknown): string => {
  const head =
    err instanceof Error && err.stack
      ? err.stack.split("\n").slice(1, 4).join(" | ")
      : "";
  return head ? String(err) + " | " + head : String(err);
};


const passthroughFetch = (req: Request): Promise<Response> =>
  fetch(req).catch(() => Response.error());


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


let jarPruneTicks = 0;
let jarPruneInFlight = false;

/* Exported for the #366 prune-options regression test only. */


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
    
    .matchAll({ includeUncontrolled: true, type: "all" })
    .then((clients) => pruneJarClients(new Set(clients.map((client) => client.id))))
    .catch(() => undefined)
    .finally(() => { jarPruneInFlight = false; });
}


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
      
      const route = decodePath(u.pathname) ?? recoverPath(u.pathname);
      const dest = route ? mergeRouteSearch(route, u.search) : "";
      if (!route || !/^https?:\/\//i.test(dest)) { verdict("skip:engine-route", dest); return; }
      const rtype = (destKind === "modulepreload" ? "script" : classifyRtype(destKind, "").toLowerCase()) as ResourceType;
      if ((await applyRules(await loadRules(), dest, rtype, ctx.initiator)).action === "block") {
        verdict("skip:blocked", dest);
        return;
      }
      
      if (requestHasCredentials(new Request(u.href), dest, ctx.clientId)) { verdict("skip:credentials", dest); return; }
      if (sink.full()) { verdict("skip:full", dest); return; }
      verdict("prefetch", dest);
      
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
  
  if (url.pathname === NAVSET_PATH) {
    e.respondWith(navsetRedirect(e, url));
    return;
  }
  
  if (e.request.mode === "navigate" || isWorkerDestination(e.request.destination)) {
    armVctxPending(e.resultingClientId || e.clientId);
  }
  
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
              
              stTok !== null)
          ) markJarClientUnbound(e.clientId);
        } catch {
          
        }
        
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
      
    }
  }
  scheduleJarClientPrune();
  
  if (isOpaqueUrl(url)) {

    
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
  
  const foreign = url.origin !== self.location.origin;
  if (!foreign) {
    if (url.pathname.startsWith("/wisp/")) return; // transport endpoint: passthrough
    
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
        
    if (url.pathname.startsWith(EXT_ROUTE) || url.pathname.startsWith(CS_ROUTE)) {
      e.respondWith(
        (async () => {
          
          if (engineReady) await raceBoot(engineReady, "extension subsystem boot");
          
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
            
            {
              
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
    
    if (e.request.mode === "navigate" || reqDest(e.request) === "document") {
      const rooted = rootedPageGrant(e.request, url, e.clientId || undefined);
      if (rooted) {
        e.respondWith(
          (async () => {
            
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
  
  let releaseGhosteryHold!: () => void;
  const ghosteryHold = new Promise<void>((resolve) => {
    releaseGhosteryHold = resolve;
  });
  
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
      
      const legacyCacheReady = timeBoot(
        "legacy-cache",
        raceBoot(discardLegacyPageCache(), "legacy page cache discard", PRE_DEADLINE_BOUND_MS),
      );
      const engineBootReady = engineReady
        ? timeBoot("engine", raceBoot(engineReady, "engine boot"))
        : Promise.resolve(undefined);
      await Promise.all([
        timeBoot("route", routeReady),
        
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
      
      let dest0: string | null;
      
      let routeCarriesQuery = false;
      
      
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
      
      const reqMintedHandle = qHandle !== null || stTok !== null || url.pathname.startsWith(NAVH + "/");
      
      let surfaceVouched = false;
      
      const qTok =
        qHandle !== null || queryHandlePathShaped(url.pathname)
          ? null
          : queryHandleToken(url.search) ?? stTok;
      const qExp =
        qTok !== null && e.request.method === "GET" && e.request.mode === "navigate"
          ? decodeExpiredNavHandle(qTok)
          : null;
      if (qExp !== null) {
        
        const qRaw = url.search.startsWith("?") ? url.search.slice(1) : "";
        const qRest = qRaw.split("&").filter((p) => p !== NAVQ_PARAM + "=" + qTok);
        
        const qFull =
          qExp.destination +
          restoreLeadingSlashes(url.pathname) +
          (qRest.length > 0 ? "?" + qRest.join("&") : "");
        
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
        
        return navOutcome(e, url, 404, "route", "zeolite: bad or expired query handle");
      }
      
      const shellHijack = async (destUrl: string): Promise<Response | null> => {
        
        const replacesRaw = (e as FetchEvent & { replacesClientId?: string })
          .replacesClientId;
        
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
        
        const foreignEsc = await shellHijack(url.href);
        if (foreignEsc) return foreignEsc;
        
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
          
          if (strictOpacityEnabled()) opacityDowngrade(e, "plaintext cross-origin request", url.href);
        }
      } else if (qHandle !== null && url.pathname !== "/widget/app/so") {
        
        
        dest0 = qHandle.destination;
        
        if (decodeClientUrl(url) === null) {
          recordRealmOrigin(e.resultingClientId || e.clientId || "", dest0);
        }
      } else if (url.pathname.includes(NAVP)) {
        
        
        
        
        const nestedNav =
          e.request.mode === "navigate" && reqDest(e.request) !== "document";
        const navpTok = queryHandleToken(url.search) ?? stTok;
        let navpBase = navpTok ? decodeNavHandle(navpTok) : null;
        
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
            
            navpBase =
              ctx && /^https?:/i.test(ctx.currentUrl)
                ? ctx.currentUrl
                : ctx && /^https?:/i.test(ctx.targetOrigin)
                  ? ctx.targetOrigin
                  : null;
          }
        }
        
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
              
            }
            for (const cand of pu) {
              try {
                const rec = await navGet(e.clientId || e.resultingClientId || "", cand);
                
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
        
        if (!navpBase && nestedNav) {
          const ctx7 = contextOf(VCTX, e.clientId);
          navpBase =
            ctx7 && /^https?:/i.test(ctx7.currentUrl)
              ? ctx7.currentUrl
              : ctx7 && /^https?:/i.test(ctx7.targetOrigin)
                ? ctx7.targetOrigin
                : null;
        }
        
        let effBase7: string | null = null;
        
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
        
        if (e.request.method === "GET" && e.request.mode === "navigate") {
          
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
        
        const navBytes = b64uDecode(url.pathname.slice(NAV.length + 1).split(/[?#]/)[0]);
        const nav = navBytes ? new TextDecoder().decode(navBytes) : null;
        
        if (!nav || !/^https?:\/\//.test(nav)) return navOutcome(e, url, 404, "route", "zeolite: bad route");
        
        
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
        
        routeCarriesQuery = true;
      } else if (url.pathname.startsWith(NAVH + "/")) {
        
        const navhTail = url.pathname.slice(NAVH.length + 1).split(/[?#]/)[0];
        
        const handleDest = navhTail.includes("/") ? null : decodeNavHandle(navhTail);
        if (handleDest) {
          dest0 = handleDest;
          
          routeCarriesQuery = true;
        } else if (e.request.mode === "navigate") {
          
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
          
          routeCarriesQuery = true;
        } else {
          
          const navhCtx = contextOf(VCTX, e.clientId);
          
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
          routeCarriesQuery = true; 
        }
      } else if (isEnginePath(url.pathname)) {
        let raw = decodePath(url.pathname);
        
        if (raw && strictOpacityEnabled() && !looksKeyedToken(url.pathname))
          opacityDowngrade(e, "legacy route", raw);
        let carriesQuery = true;
        
        if (!raw) raw = recoverPath(url.pathname);
        
        if (
          !raw &&
          e.request.mode !== "navigate" &&
          !looksKeyedToken(url.pathname)
        ) {
          
          const stripped = url.pathname.slice(currentPrefix().length);
          const relTail = (stripped === "" ? "/" : stripped) + url.search;
          raw = resolveRelative(VCTX, e.clientId, relTail);
          
          if (!raw) {
            await awaitVctxPending(e.clientId, VCTX_PENDING_BUDGET_MS);
            raw = resolveRelative(VCTX, e.clientId, relTail);
          }
          
          if (!raw && (await rehydrateClientContext(e.clientId)))
            raw = resolveRelative(VCTX, e.clientId, relTail);
          if (!raw && e.request.referrer)
            raw = referrerDest(e.request.referrer, relTail);
          if (raw) carriesQuery = false;
        }
        
        if (!raw) {
          
          if (looksKeyedToken(url.pathname)) {
            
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
        
        if (
          navHandlesEnabled() &&
          e.request.mode === "navigate" &&
          url.pathname === new URL(self.registration.scope).pathname &&
          url.searchParams.get("url")
        ) {
          return navOutcome(e, url, 403, "blocked", "zeolite: plaintext ?url= embed refused (navHandles opt-in; use zl:navHandle)");
        }
        
        if (
          strictOpacityEnabled() &&
          e.request.mode === "navigate" &&
          url.pathname === new URL(self.registration.scope).pathname &&
          url.searchParams.get("url")
        )
          opacityDowngrade(e, "plaintext ?url= embed", url.href);
        
        const legacyFirst = decodeLegacyRoute(url.pathname);
        
        const joinedFirst = legacyFirst ? null : recoverJoinedPath(url.pathname);
        let ctxDest = legacyFirst || joinedFirst !== null
          ? null
          : resolveRelative(VCTX, e.clientId, url.pathname + url.search);
        
        if (!legacyFirst && joinedFirst === null && !ctxDest) {
          await awaitVctxPending(e.clientId, VCTX_PENDING_BUDGET_MS);
          ctxDest = resolveRelative(VCTX, e.clientId, url.pathname + url.search);
        }
        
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
              
              return navOutcome(
                e,
                url,
                404,
                "route",
                "zeolite: undecodable legacy route",
              );
            } else {
              
              const cdnRealmDest = await fallbackRealmDest(
                e.clientId,
                url,
                e.request.method,
              );
              let realmDest = cdnRealmDest;
              if (!realmDest) {
                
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
                
                recordRealmOrigin(e.resultingClientId || e.clientId || "", realmDest);
              } else {
                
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
      
      
      
      
      const bareDest = dest0.startsWith("http")
        ? dest0.split("#", 1)[0] || dest0
        : dest0;
      // Query string travels outside the encoded destination - engine
      // routes only (see routeCarriesQuery above). A token-encoded
      
      // key (see mergeRouteSearch for the live-strand reasoning).
      let target = routeCarriesQuery && url.search ? mergeRouteSearch(bareDest, url.search) : bareDest;
      
      
      if (url.searchParams.get("zlHttpOk") === "1") {
        httpExemptAdd(target);
        if (routeCarriesQuery && url.search) {
          const q = new URLSearchParams(url.searchParams);
          q.delete("zlHttpOk");
          const qs = q.toString();
          target = qs ? mergeRouteSearch(bareDest, "?" + qs) : bareDest;
        }
      }
      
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
      
      
      let challengeReanchor: string | null = null;
      if (isPassChallenge(target)) {
        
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
          
          CAPTCHA_TRACE.observe({ attemptId: ctid, clientId: e.resultingClientId || e.clientId, stage: "BOOTSTRAP_SEEN", url: target, note: "pass-challenge redir rewritten" });
          target = fixed;
          
          if (e.request.mode === "navigate" && e.request.method === "GET") {
            const navhTok = queryHandleToken(url.search) ?? stTok;
            const root = navhTok ? decodeNavHandleRoot(navhTok) ?? undefined : undefined;
            challengeReanchor = challengeReanchorUrl(fixed, root);
          }
        }
      }

      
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

      
      let initiator: string | undefined;
      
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

      
      const mainSurfaceNav =
        e.request.mode === "navigate" &&
        reqMintedHandle &&
        ctx?.mainSurface === true;

      
      const committedUrl = rawClientUrl ?? (e.request.referrer || undefined);
      if (committedUrl) target = virtualizeCommittedPathInSearch(target, committedUrl, initiator);

      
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
        
        CAPTCHA_TRACE.observe({ attemptId: ctid, clientId: e.resultingClientId || e.clientId, stage: e.request.destination === "iframe" || e.request.destination === "frame" ? "FRAME_HANDSHAKE" : "ASSET_LOAD", url: target, note: "recaptcha co= virtualized" });
        target = coFixed;
      }

      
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
        
        CAPTCHA_TRACE.observe({ attemptId: htid, clientId: e.resultingClientId || e.clientId, stage: e.request.destination === "iframe" || e.request.destination === "frame" ? "FRAME_HANDSHAKE" : "ASSET_LOAD", url: target, note: "hcaptcha host= virtualized" });
        target = hcFixed;
      }

      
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
          
        }
      }

      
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
          
        }
      }

      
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
          
        }
      }

      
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

      
      const shellEsc = await shellHijack(target);
      if (shellEsc) return shellEsc;

      if (siteDisabled(target)) {
        
        return navOutcome(e, url, 403, "blocked", "zeolite: site disabled for this engine");
      }

      
      
      const docSri = (abs: string, integrity: string): void => {
        const c = e.resultingClientId || e.clientId;
        if (c) sriNote(SRI, c, abs, integrity);
      };
      
      const docMap = (body: string): void => {
        if (e.request.mode !== "navigate") return;
        const pk = pageKeyOf(target, self.location.origin);
        if (pk) importmapNote(MAPS, pk, body);
      };

      if (e.request.mode === "navigate" || isWorkerDestination(e.request.destination)) {
        const newClient = e.resultingClientId || e.clientId;
        
        if (e.request.mode === "navigate") markProxiedClient(newClient);
        
        const clientKind = e.request.destination === "worker" || e.request.destination === "sharedworker" ? e.request.destination : "window";
        
        
        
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
        
        if (newClient) settleVctxPending(newClient, estCtx);
        if (estCtx) {
          capContexts(VCTX, VCTX_CAP);
          
          if (e.request.mode === "navigate") {
            try {
              const vo = new URL(target).origin;
              const tu = new URL(target);
              const clean = self.location.origin + tu.pathname + tu.search;
              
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
        
        if (e.request.mode === "navigate") {
          sriClearClient(SRI, newClient);
          
          cspClearClient(CSPREG, newClient);
          
          const navMapKey = pageKeyOf(target, self.location.origin);
          if (navMapKey) importmapReset(MAPS, navMapKey);
        }
      }

      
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
        
        let wireShot: Record<string, string> | undefined;
        let tSend = 0;
        
        let bodyShot: string | undefined;
        const traceId = DIAG.trace(e.resultingClientId || e.clientId);
        DIAG.stage(traceId, "REQUEST_INTERCEPTED", { url: target });
        
        if (e.request.mode === "navigate") {
          recordNavigation(target, e.resultingClientId || e.clientId, traceId, e.request.destination, e.request.headers.get("sec-fetch-user") === "?1");
          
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
          
          if (wireShot) d.wireHeaders = wireShot;
          if (tSend) d.stages = { pre: tSend - t0 };
          if (bodyShot !== undefined) d.requestBody = bodyShot;
          if (foreign) d.crossOrigin = true;
          if (resp) {
            d.respHeaders = flatRed(resp.headers);
            
            const jh = jarHeaders(resp);
            const getSetCookie = (jh as Headers & { getSetCookie?: () => string[] }).getSetCookie;
            const setCookies = typeof getSetCookie === "function" ? getSetCookie.call(jh) : [];
            if (setCookies.length) d.cookies = setCookies.map((c) => c.split("=", 1)[0]);
          }
          return d;
        };
        
        const dest = reqDest(e.request);
        let decision = decideTransport(target, dest);
        
        if (e.request.mode === "navigate") WEBNAV.beforeNavigate(target);
        
        const wrTypeOf = wrType(dest);
        const wrDetails = {
          requestId: traceId,
          url: target,
          method: e.request.method,
          type: wrTypeOf,
          
          tabId: wrTabFor(initiator, wrTypeOf === "main_frame" ? target : undefined),
          ...(wrTypeOf === "main_frame" ? { frameId: 0, parentFrameId: -1 } : {}),
          timeStamp: Date.now(),
        };
        let lastHopUrl = target;
        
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
          
          decision = decideTransport(target, dest);
        }
        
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
        
        const [engineRules, policy] = await Promise.all([loadRules(), loadPolicy()]);
        const rtype = classifyRtype(dest, "").toLowerCase() as ResourceType;
        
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
          
          const blockDecision: TransitDecision = { mode: "Blocked", reason: ruleDec.action === "block" ? "BLOCKED_RULES" : "BLOCKED_INTERCEPT" };
          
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
          
          if (e.request.mode !== "navigate") {
            
            blockedPageNotice(e.clientId, target, ruleDec.action === "block" ? "rules" : "intercept");
            return Response.error();
          }
          return navOutcome(e, url, 403, "blocked", "zeolite: request blocked");
        }
        if (ruleDec.url || ic.url) target = destUpgraded(ic.url ?? ruleDec.url ?? target);

        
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
            
            blockedPageNotice(e.clientId, target, "csp");
            return Response.error();
          }
        }

        
        const bypassArmed = e.request.mode === "navigate" && reloadBypassArmed();
        if (bypassArmed) setReloadBypass(false);
        if (
          e.request.method === "GET" &&
          !bypassArmed &&
          !requestHasCredentials(e.request, target, cookieClientId)
        ) {
          const hit = await raceBoot(pageCacheMatch(e.request, (p) => e.waitUntil(p), { clientId: cookieClientId, initiator: initiator ?? undefined, navigation: e.request.mode === "navigate" }), "page cache match", PRE_DEADLINE_BOUND_MS);
          
          if (hit && !(experimentalEnabled("cspTranslation") && DOC_DESTS.has(dest.toLowerCase()))) {
            
            const plan = planResponseTransit(decision, hit.headers.get("content-type") ?? "", dest, target, policyRule, hit.headers);
            const dec = plan.decision;
            if (experimentalEnabled("adaptiveTransit"))
              traceDecision({ subsystem: "transport", rule: "adaptive-shadow",
                original: decision.mode, result: plan.strategy + ":" + plan.evidence,
                resource: rtype, traceId }, true);
            
            traceDecision({ subsystem: "transport", rule: "adaptive-picker", original: dec.mode,
              result: plan.strategy + ":" + plan.evidence, resource: rtype, traceId });
            const chNative = isCdnCgiUrl(target);
            transitRecord(traceId, target, dec);
            
            if (dec.mode === "RewriteFallback")
              DIAG.stage(traceId, "TRANSPORT_FALLBACK", { url: target, message: dec.reason + (dec.ruleId ? " (policy " + dec.ruleId + ")" : "") });
            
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
            
            
            if (hit.status === 304) return surfaceNotModified(hit.headers);
            if (hit.status !== 200) {
              /* #338: served without internal bookkeeping headers. */
              const kept = stripInternalHeaders(hit.headers);
              return hit.body
                ? new Response(hit.body, { status: hit.status, headers: kept })
                : new Response(null, { status: hit.status, headers: kept });
            }
            
            const hitCt = hit.headers.get("content-type") ?? "";
            if (needsScriptBodyMask(dest, e.request.destination, hitCt)) {
              recordMaskedScript(target, e.request.referrer, target);
              return maskedScriptResponse(hit.status, hitCt);
            }
            
            const hitHeaders = stripInternalHeaders(hit.headers);
            hitHeaders.delete("content-encoding");
            hitHeaders.delete("content-length");
            
            
            
            if (DOC_DESTS.has(dest) && isHtml(hit) && hit.body && !chNative && dec.mode === "RewriteFallback") {
              const chRules = await siteRules();
              const chRule = ruleFor(chRules, target);
              const csInject = csInjectUrls(target, e.request, e.request.referrer);
              
              const cosmeticStyle = await ghosteryCosmeticsForDocument(engineRules, target, dest, traceId);
              const hitCt = hit.headers.get("content-type") ?? "text/html";
              /* Issue B: the served copy is re-encoded UTF-8. */
              hitHeaders.set("content-type", utf8ContentType(hitCt));
              return new Response(
                rewriteStream(hit.body, cacheRewriteBase(hit, target), chRule, csInject, hitCt, () => {
                  if (e.request.mode === "navigate") WEBNAV.completed(target);
                }, true, docSri, docMap,
                
                
                (vb) => pushVbase(e.clientId ?? "", e.resultingClientId ?? "", vb), traceId,
                cosmeticStyle,
                
                bscframeDoc(target) ? await sentinelAncPath(e) : undefined,
                
                (items) => prefetchSinkFor(e, initiator).push(items)),
                { status: hit.status, headers: hitHeaders },
              );
            }
            if (isCss(hit) && hit.body && !chNative) {
              const hitCt = hit.headers.get("content-type") ?? "text/css";
              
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
            
            if (
              isJs(hit, e.request.destination) &&
              (e.request.destination === "script" || e.request.destination === "") &&
              hit.body &&
              !chNative
            ) {
              const jsCt = hit.headers.get("content-type") ?? "";
              
              const jsExp =
                e.request.destination === "script"
                  ? sriExpectation(SRI, e.clientId, target)
                  : undefined;
              const hitBuf = await hit.arrayBuffer();
              if (jsExp) {
                
                const jsVerdict = await sriVerifyBytes(
                  hitBuf, jsExp, hitBuf.byteLength > SRI_VERIFY_BYTE_CAP,
                );
                hitHeaders.set(
                  "x-zl-sri",
                  jsVerdict === "verified" ? "verified" : "skipped:cache-transformed-body",
                );
              }
              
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
              
              /* #618: the fresh path's twin relaxation. */
              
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
              
              const afterSpecifiers = src;
              let literalOut: string | null = src;
              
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
                  
                  src = await rewriteJsBody(src, cacheRewriteBase(hit, target), initiator, recaptchaReleaseScript(target), !!contextOf(VCTX, e.clientId)?.subframe);
                  literalOut = src;
                } catch (err) {
                  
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
        
        let curStage: DiagStage = "UPSTREAM_REQUEST";
        try {
          DIAG.stage(traceId, "UPSTREAM_REQUEST", { url: target });
          const fwd = forwardedHeaders(e.request, target, initiator, mainSurfaceNav);
          
          DNR.applyRequestHeaders({ ...wrDetails, initiator }, fwd);
          
          const replaced = WEBREQ.beforeSendHeaders(wrDetails, fwd);
          const sendHeaders = replaced ?? fwd;
          
          const prePlugin = new Set(sendHeaders.keys());
          await applyOnRequest(plugins, target, sendHeaders);
          const injectedKeys = new Set(Object.keys(extraHeaders));
          for (const k of sendHeaders.keys()) if (!prePlugin.has(k)) injectedKeys.add(k);
          for (const [k, v] of Object.entries(extraHeaders)) sendHeaders.set(k, v);
          
          let identityProfile = getFpProfile();
          if (!identityProfile) identityProfile = (await siteProfileFor(target))?.p ?? null;
          if (identityProfile) {
            sendHeaders.set("accept-language", acceptLanguageValue(identityProfile.languages));
            if (identityProfile.matchUserAgent !== false) sendHeaders.set("user-agent", identityProfile.userAgent);
          } else {
            const ruleUa = siteUaFor(target);
            if (ruleUa) sendHeaders.set("user-agent", ruleUa);
          }
          
          const wireUa = sendHeaders.get("user-agent") ?? "";
          
          // low- and high-entropy brand lists can never disagree.
          const nativeIdentity = !identityProfile && wireUa === (e.request.headers.get("user-agent") ?? "");
          if (identityProfile?.matchUserAgent !== false) {
            applyChUa(sendHeaders, wireUa, nativeIdentity);
          }
          
          await applyAcceptedChUa(sendHeaders, target, wireUa, nativeIdentity);
          
          applyGlifFlowHeader(sendHeaders, target);
          
          const initCtx =
            contextOf(VCTX, e.clientId) ?? (await rehydrateClientContext(e.clientId));
          const reqCtx: CookieRequestContext = {
            /* #267: the jar profile follows the requesting client. */
            clientId: cookieClientId,
            
            initiator:
              initCtx?.currentUrl ??
              (e.request.referrer
                ? referrerDest(e.request.referrer, foreign ? "/" : url.pathname + url.search) ?? undefined
                : undefined),
            
            navigation:
              (e.request.mode === "navigate" || dest === "document") &&
              (e.request.method === "GET" || e.request.method === "HEAD"),
          };
          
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
          
          const jarCookie = credsEligible(target) ? cookieHeaderFor(target, reqCtx) : "";
          if (jarCookie) sendHeaders.set("cookie", jarCookie);
          else sendHeaders.delete("cookie");
          
          let hopUrl = target;
          let hopMethod = e.request.method;
          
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
          
          let hopSpool: SpoolHandle | null = null;
          const releaseHopSpool = (): void => {
            const s = hopSpool;
            if (!s) return;
            hopSpool = null;
            e.waitUntil(s.release().catch(() => {}));
          };
          
          if (hopBody != null) {
            const buffered = await replayableInit(
              { method: hopMethod, headers: sendHeaders, body: hopBody, signal: e.request.signal },
              
              { hopReplay: true, spoolAuthorized: spoolUploadsEnabled(), traceId },
            );
            hopBody = buffered.body ?? null;
            if (buffered.spool) {
              
              hopBody = buffered.spool.file;
              hopSpool = buffered.spool;
            }
          }
          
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
          
          const navAbort = reqCtx.navigation ? new AbortController() : null;
          const reqSignal = e.request.signal;
          if (navAbort && reqSignal) {
            if (reqSignal.aborted) navAbort.abort(reqSignal.reason);
            else reqSignal.addEventListener("abort", () => navAbort!.abort(reqSignal!.reason), { once: true });
          }
          const hopSignal = navAbort ? navAbort.signal : reqSignal;
          
          WEBREQ.sendHeaders(wrDetails, sendHeaders);
          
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
            
            releaseHopSpool();
            throw err;
          }
          
          noteUpstreamAcceptCh(hopUrl, resp.headers);
          
          for (let hops = 0; REDIRECT_STATUSES.has(resp.status) && hops < MAX_REDIRECT_HOPS; hops++) {
            
            const hopAdmitted = credsEligible(hopUrl) ? applySetCookie(hopUrl, jarHeaders(resp), cookieClientId) : [];
            if (hopAdmitted.some((r) => r.stored || r.deleted)) {
              void pushDocCookieView(e.clientId);
              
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
            
            next = destUpgraded(next);
            
            if (new URL(next).origin !== new URL(hopUrl).origin) {
              sendHeaders.delete("authorization");
              stripCrossOriginHopHeaders(sendHeaders, injectedKeys);
            }
            const stillStream = hopBody != null && typeof (hopBody as ReadableStream).getReader === "function";
            if (resp.status === 307 || resp.status === 308) {
              if (stillStream) break; /* announced over the cap: one-shot stream */
            } else if (resp.status === 303 ? hopMethod !== "HEAD" : hopMethod === "POST") {
              
              hopMethod = "GET";
              hopBody = undefined;
              sendHeaders.delete("content-type");
              sendHeaders.delete("content-length");
              sendHeaders.delete("transfer-encoding");
            } else if (stillStream) {
              break; /* announced over the cap: one-shot stream */
            }
            
            const hopCookie = credsEligible(next) ? cookieHeaderFor(next, reqCtx) : "";
            if (hopCookie) sendHeaders.set("cookie", hopCookie);
            else sendHeaders.delete("cookie");
            DIAG.stage(traceId, "REDIRECT_HOP", { url: hopUrl, message: "hop -> " + next });
            const redirectFrom = hopUrl;
            hopUrl = next;
            lastHopUrl = next;
            
            if (resp.body) void Promise.resolve(resp.body.cancel()).catch(() => {});
            
            const hopRule = applyRules(engineRules, hopUrl, rtype, initiator, e.request.destination);
            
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
                
                releaseHopSpool();
                return ghosteryResponse;
              }
              releaseHopSpool();
              return navOutcome(e, url, 403, "blocked", "zeolite: redirect hop blocked");
            }
            
            if (hopRule.headers) {
              for (const [k, v] of Object.entries(hopRule.headers)) {
                sendHeaders.set(k, v);
                injectedKeys.add(k);
              }
            }
            
            await new Promise((r) => setTimeout(r, 10));
            
            WEBREQ.beforeRedirect({ ...wrDetails, url: redirectFrom }, next, resp.status, resp.headers);
            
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
              
              releaseHopSpool();
              throw err;
            }
            
            noteUpstreamAcceptCh(hopUrl, resp.headers);
          }
          
          
          releaseHopSpool();
          resp = withBodyStallDeadline(resp, BODY_STALL_DEADLINE_MS, traceId, target);
          curStage = "UPSTREAM_RESPONSE";
          
          const refetchFinalHop = (): Promise<Response> =>
            upstreamFetch(hopUrl, { method: hopMethod, headers: sendHeaders, body: hopBody, signal: hopSignal }, policy, rtype, traceId);
          
          if (resp.status === 200 && (dest === "script" || dest === "style") && initiator)
            recordAssetBase(initiator, target);
          
          if (
            resp.status === 200 &&
            dest === "script" &&
            initiator &&
            /javascript|ecmascript/i.test(resp.headers.get("content-type") ?? "")
          )
            recordScriptUrl(initiator, hopUrl !== target ? hopUrl : target);
          if (resp.status >= 400 && isRecoverableAssetDest(dest)) {
            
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
          
          recordUpstreamStatus(traceId, resp.status, hopUrl);
          
          if (resp.status === 202 && (resp.body === null || resp.headers.get("content-length") === "0"))
            recordUpstreamEmptyAccepted(traceId, hopUrl);
          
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
          
          const finalUrl = typeof resp.url === "string" ? resp.url : "";
          const finalDest = hopUrl !== target ? hopUrl : finalUrl && finalUrl !== target ? finalUrl : undefined;
          
          const wrDetailsFinal = { ...wrDetails, url: finalDest ?? hopUrl };
          if (finalDest) {
            DIAG.stage(traceId, "REDIRECTED", { url: target, message: "final destination " + finalDest });
            
            if (
              e.request.mode === "navigate" ||
              isWorkerDestination(e.request.destination)
            ) {
              const navClient = e.resultingClientId || e.clientId;
              /* #596: same client-kind decision as the pre-transport seam. */
              const navKind = e.request.destination === "worker" || e.request.destination === "sharedworker" ? e.request.destination : "window";
              
              
              
              const estNav = navClient
                ? establishContext(VCTX, navClient, finalDest, navKind, reqMintedHandle, e.request.destination === "iframe", surfaceVouched)
                : null;
              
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
          
          const admitted = credsEligible(finalDest ?? hopUrl) ? applySetCookie(finalDest ?? hopUrl, jarHeaders(resp), cookieClientId) : [];
          
          if (admitted.some((r) => r.stored || r.deleted)) {
            void pushDocCookieView(e.clientId);
            
            e.waitUntil(flushJarPersist());
          }
          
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
          
          applyEngineCors(headers, self.location.origin, e.request.credentials);
          
          DNR.applyResponseHeaders({ ...wrDetailsFinal, initiator }, headers);
          
          const rHeaders = WEBREQ.headersReceived(wrDetailsFinal, resp.status, headers);
          const outHeaders = rHeaders ?? headers;
          
          WEBREQ.responseStarted(wrDetailsFinal, resp.status);
          
          if (experimentalEnabled("cspTranslation")) {
            const cspDoc = DOC_DESTS.has(dest.toLowerCase());
            const docClient = e.resultingClientId || e.clientId;
            applyExperimentalCsp(outHeaders, resp.headers,
              resp.headers.get("content-type") ?? "", cspDoc);
            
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
          
          
          if (outHeaders.has("location")) {
            
            mapLocationHeader(outHeaders, finalDest ?? target);
          }
          
          mapRefreshHeader(outHeaders, finalDest ?? target);
          
          void applyOnResponse(plugins, target, resp.status, outHeaders);
          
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
              
              outHeaders.delete("content-length");
              WEBREQ.completed({ ...wrDetailsFinal, statusCode: resp.status });
              return new Response(rIc.body(await resp.text()), {
                status: resp.status,
                headers: outHeaders,
              });
            }
          }
          
          const respCt = resp.headers.get("content-type") ?? "";
          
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
          
          const workerServe = isWorkerDestination(e.request.destination) && !!resp.body;
          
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
          
          const sct = resp.headers.get("content-type") ?? "";
          if (needsScriptBodyMask(dest, e.request.destination, sct)) {
            recordMaskedScript(target, e.request.referrer, target);
            WEBREQ.completed({ ...wrDetailsFinal, statusCode: resp.status });
            return maskedScriptResponse(resp.status, sct);
          }
          
          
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
          
          if (DOC_DESTS.has(dest) && (isHtml(resp) || respCt === "") && resp.body && !cdnCgiNative && dec.mode === "RewriteFallback") {
            curStage = "REWRITE_STARTED";
            DIAG.stage(traceId, "REWRITE_STARTED", { url: target, message: "html rewrite stream wired" });
            traceDecision({ subsystem: "rewriter", rule: "html", original: target, result: "streaming", resource: rtype, traceId });
            
            if (e.request.mode === "navigate") {
              WEBNAV.committed(target);
              HISTORY.noteVisit(target);
            }
            const csInject = csInjectUrls(target, e.request, e.request.referrer);
            
            const cosmeticStyle = await ghosteryCosmeticsForDocument(engineRules, target, dest, traceId);
            const rewriteDone = () => {
              
              WEBNAV.completed(target);
              WEBREQ.completed({ ...wrDetailsFinal, statusCode: resp.status });
            };
            if (respCt !== "") {
              
              outHeaders.set("content-type", utf8ContentType(respCt));
              return new Response(
                rewriteStream(
                  resp.body, finalDest ?? target, rule, csInject, respCt, rewriteDone, true, docSri, docMap,
                  /* #532: the effective-base delivery seam. */
                  (vb) => pushVbase(e.clientId ?? "", e.resultingClientId ?? "", vb),
                  traceId,
                  /* #551: the cosmetic <style> rides the init splice. */
                  cosmeticStyle,
                  
                  bscframeDoc(finalDest ?? target) ? await sentinelAncPath(e) : undefined,
                  
                  (items) => prefetchSinkFor(e, initiator).push(items),
                  
                  e.request.destination === "iframe" || e.request.destination === "frame",
                ),
                {
                  status: resp.status,
                  headers: outHeaders,
                },
              );
            }
            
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
                  
                  bscframeDoc(finalDest ?? target) ? await sentinelAncPath(e) : undefined,
                  
                  (items) => prefetchSinkFor(e, initiator).push(items),
                  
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
            
            curStage = "REWRITE_STARTED";
            DIAG.stage(traceId, "REWRITE_STARTED", { url: target, message: "worker prelude + specifier pass" });
            traceDecision({ subsystem: "rewriter", rule: "worker-imports", original: target, result: "rewritten", resource: rtype, traceId });
            const refPage = e.request.referrer
              ? referrerDest(e.request.referrer, "")
              : null;
            const wrPk = refPage ? pageKeyOf(refPage, self.location.origin) : null;
            
            const wrBare = wrPk
              ? (spec: string) => resolveBareImportFor(MAPS, wrPk, target, spec)
              : undefined;
            
            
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
            
            DIAG.stage(traceId, "REWRITE_COMPLETED", { url: target, category: "REWRITE" });
            WEBREQ.completed({ ...wrDetailsFinal, statusCode: resp.status });
            
            outHeaders.set("content-type", utf8ContentType(respCt));
            const out = new Response(prelude + src, { status: resp.status, headers: outHeaders });
            if (e.request.method === "GET")
              void pageCacheStore(e.request, out.clone(), false, finalDest, cookieClientId);
            return out;
          }
          
          if (JS_TRANSFORM_DESTS.has(e.request.destination) && isJs(resp, e.request.destination) && resp.body && !policyNativeJs && !cdnCgiNative) {
            curStage = "REWRITE_STARTED";
            
            recordServeFailure(target, classifyServeFailure(resp.status, null, isChallengeMitigated(resp.headers)));
            DIAG.stage(traceId, "REWRITE_STARTED", { url: target, message: "page script specifier + body pass" });
            traceDecision({ subsystem: "rewriter", rule: "script-imports", original: target, result: "rewritten", resource: rtype, traceId });
            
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
            
            
            const afterSpecifiers = src;
            let literalOut: string | null = src;
            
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
            
            const jsOutcome = planJsServeOutcome(jsRaw, afterSpecifiers, literalOut);
            recordJsServeOutcome(target, jsOutcome);
            if (jsOutcome.provenUnchanged) netLogAnnotateRewrite(traceId, "js-proven-unchanged");
            else if (jsOutcome.literalChanged) netLogAnnotateRewrite(traceId, "js-literal-rewritten");
            else if (jsOutcome.specifierChanged) netLogAnnotateRewrite(traceId, "js-specifier-rewritten");
            
            DIAG.stage(traceId, "REWRITE_COMPLETED", { url: target, category: "REWRITE" });
            WEBREQ.completed({ ...wrDetailsFinal, statusCode: resp.status });
            
            outHeaders.set("content-type", utf8ContentType(respCt));
            const out = new Response(src, { status: resp.status, headers: outHeaders });
            if (e.request.method === "GET")
              void pageCacheStore(e.request, out.clone(), false, finalDest, cookieClientId);
            return out;
          }
          WEBREQ.completed({ ...wrDetailsFinal, statusCode: resp.status });
          
          if (resp.status === 304) return surfaceNotModified(outHeaders);
          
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
              
              const zoneHost = originOf(target)?.host ?? "";
              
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
            
            e.request.mode === "navigate" ? { url: url.href, clientId: e.clientId } : undefined,
          );
          if (dl) return dl;
          return new Response(resp.body, { status: resp.status, headers: outHeaders });
        } catch (err) {
          
          const failure = classifyStageFailure(curStage);
          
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
  
  e.respondWith(
    responsePromise.catch((err: unknown) => {
      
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
      
      
      if (!tokenBase && contextUrl) {
        try {
          const cu = new URL(contextUrl);
          
          const cp = cu.pathname.startsWith("/") ? cu.pathname.slice(1) : cu.pathname;
          const abs = tail.slice(slash + 1);
          if (cp !== "" && (abs === cp || abs.startsWith(cp + "/"))) {
            return new URL(abs, cu.origin + "/").href;
          }
        } catch {
          /* fall through to the append base */
        }
      }
      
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
    
    return contextUrl ? resolved(contextUrl) : null;
  }
  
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
  
  return du.origin + du.pathname + (u.search || du.search);
}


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
  
  if (dec !== engineOrigin && dec !== engineOrigin + ":443" && dec !== engineOrigin + ":80")
    return target;
  
  let parent: string | null = referrerOrigin(referrer, initiator);
  
  if (parent === engineOrigin || parent === engineOrigin + ":443" || parent === engineOrigin + ":80")
    parent = null;
  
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
  
  if (dec !== engineOrigin && dec !== engineOrigin + ":443" && dec !== engineOrigin + ":80")
    return target;
  
  const parent = referrerOrigin(referrer, initiator);
  if (!parent) return target;
  return u.href.replace(m[0], m[1] + "origin=" + encodeURIComponent(parent));
}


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
  
  if (dec !== engineOrigin && dec !== engineOrigin + ":443" && dec !== engineOrigin + ":80")
    return target;
  
  const parent = referrerOrigin(referrer, initiator);
  if (!parent) return target;
  return u.href.replace(m[0], m[1] + "iframe-origin=" + encodeURIComponent(parent));
}


export function virtualNavQueryEngineOrigins(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  if (!u.search) return target;
  
  const home = referrerOrigin(referrer, initiator);
  if (!home || home === engineOrigin || home === engineOrigin + ":443" || home === engineOrigin + ":80")
    return target;
  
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



function isMicrosoftLoginHost(host: string): boolean {
  return (
    host === "login.microsoftonline.com" ||
    host === "login.microsoft.com" ||
    host === "login.live.com"
  );
}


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
  
  const si = target.indexOf("?");
  if (si < 0) return target;
  const tail = target.slice(si);
  if (!tail.startsWith(u.search)) return target;
  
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
  
  const page = referrerPageUrl(referrer, initiator);
  if (!page) return target;
  return u.href.replace(m[0], m[1] + "embed_url=" + encodeURIComponent(page));
}


export function virtualGiscusOrigin(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  if (u.host !== "giscus.app") return target;
  
  if (!u.pathname.endsWith("/widget")) return target;
  let eo: URL;
  try {
    eo = new URL(engineOrigin);
  } catch {
    return target;
  }
  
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
    
    if (du.origin !== eo.origin) continue;
    
    out = out.replace(m[0], m[1] + key + "=" + encodeURIComponent(page + (du.hash || "")));
  }
  return out;
}


export function virtualUtterancesOrigin(target: string, referrer: string, engineOrigin: string, initiator?: string): string {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return target;
  }
  if (!/^https?:$/.test(u.protocol)) return target;
  if (u.host !== "utteranc.es") return target;
  
  if (u.pathname !== "/utterances.html") return target;
  let eo: URL;
  try {
    eo = new URL(engineOrigin);
  } catch {
    return target;
  }
  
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
  
  if (du.origin !== eo.origin) return target;
  return u.href.replace(m[0], m[1] + "origin=" + encodeURIComponent(page));
}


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
  
  if (du.origin !== engineOrigin && du.origin !== engineOrigin + ":443" && du.origin !== engineOrigin + ":80")
    return target;
  
  const page = referrerPageUrl(referrer, initiator);
  if (!page) return target;
  return u.href.replace(m[0], m[1] + "site=" + encodeURIComponent(page));
}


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
    
    if (du.origin !== engineOrigin && du.origin !== engineOrigin + ":443" && du.origin !== engineOrigin + ":80")
      return target;
    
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


function referrerOrigin(referrer: string, initiator?: string): string | null {
  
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
      
      ref =
        decodeNavHandlePath(refU.pathname.slice(NAVH.length + 1)) ??
        decodeNavHandlePath(refU.pathname.slice(NAVH.length + 1), {expired: true});
    }
    
    if (!ref && queryHandleToken(refU.search) !== null) {
      
      ref =
        decodeQueryHandle(refU)?.destination ??
        decodeQueryHandle(refU, {expired: true})?.destination ??
        null;
    }
    
    if (!ref) {
      ref = decodeLegacyRoute(refU.pathname);
    }
    return ref ? new URL(ref).origin : null;
  } catch {
    return null;
  }
}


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
      
      
      const nd =
        decodeNavHandlePath(refU.pathname.slice(NAVH.length + 1)) ??
        decodeNavHandlePath(refU.pathname.slice(NAVH.length + 1), {expired: true});
      if (nd) ref = nd + (refU.search || "");
    }
    if (!ref && queryHandleToken(refU.search) !== null) {
      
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


function percentDecode(s: string): string {
  try {
    return decodeURIComponent(s.replace(/%(?![0-9A-Fa-f]{2})/g, "%25"));
  } catch {
    return s;
  }
}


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



export function stripCrossOriginHopHeaders(sendHeaders: Headers, injectedKeys: Iterable<string>): void {
  sendHeaders.delete("referer");
  for (const k of injectedKeys) sendHeaders.delete(k);
}

export function forwardedHeaders(req: Request, target: string, initiator?: string, mainSurface = false): Headers {
  const out = new Headers();
  
  const skip = new Set([
    "host",
    "connection",
    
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
    
    "x-zl-i",
    "sec-fetch-site",
    "sec-fetch-mode",
    "sec-fetch-dest",
    "sec-fetch-user",
    "upgrade-insecure-requests",
    
    "sec-fetch-storage-access",
    
    ...PROXY_INJECTED_HEADERS,
  ]);
  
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
    
    let ref = decodePath(refU.pathname);
    let queryReferrer = false;
    
    if (!ref && refU.pathname.startsWith(NAV + "/")) {
      const mbytes = b64uDecode(refU.pathname.slice(NAV.length + 1).split(/[?#]/)[0]);
      if (mbytes) {
        try {
          
          const d = new TextDecoder("utf-8", { fatal: true }).decode(mbytes);
          if (/^https?:\/\//.test(d)) ref = d;
        } catch {
          /* not strict UTF-8: not a marker payload */
        }
      }
    }
    
    if (!ref && refU.pathname.startsWith(NAVH + "/")) {
      
      ref = decodeNavHandlePath(refU.pathname.slice(NAVH.length + 1));
      
      if (ref === null)
        ref = decodeNavHandlePath(refU.pathname.slice(NAVH.length + 1), {expired: true});
    }
    
    if (!ref && queryHandleToken(refU.search) !== null) {
      ref = decodeQueryHandle(refU)?.destination ?? null;
      queryReferrer = ref !== null;
      
      if (ref === null) {
        ref = decodeQueryHandle(refU, {expired: true})?.destination ?? null;
        queryReferrer = ref !== null;
      }
    }
    
    if (!ref) {
      ref = decodeLegacyRoute(refU.pathname);
    }
    
    if (ref) out.set("referer", queryReferrer ? ref : mergeRouteSearch(ref, refU.search));
    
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
  
  const vo = virtualOriginHeaders(initiator, target, req.method, req.mode);
  if (vo.origin) out.set("origin", vo.origin);
  const sf = secFetchHeaders(initiator, target, req.method, req.mode, req.destination, mainSurface);
  if (sf.site) out.set("sec-fetch-site", sf.site);
  if (sf.mode) out.set("sec-fetch-mode", sf.mode);
  if (sf.dest) out.set("sec-fetch-dest", sf.dest);
  if (sf.user) out.set("sec-fetch-user", sf.user);
  if (sf.upgradeInsecureRequests) out.set("upgrade-insecure-requests", "1");
  
  
  if (rewriteRequiredDest(req.destination)) out.set("accept-encoding", "gzip, deflate");
  else if (!out.has("accept-encoding")) out.set("accept-encoding", "gzip, deflate, br, zstd");
  if (!out.has("priority")) {
    if (req.mode === "navigate") out.set("priority", "u=0, i");
    else if (req.mode === "cors") out.set("priority", "u=1, i");
  }
  
  
  const profile = getFpProfile();
  if (profile) out.set("accept-language", acceptLanguageValue(profile.languages));
  if (profile && profile.matchUserAgent !== false) {
    out.set("user-agent", profile.userAgent);
    
    if (req.mode === "navigate") {
      const navAccept = navigationAccept(profile.userAgent);
      if (navAccept) out.set("accept", navAccept);
    }
    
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




