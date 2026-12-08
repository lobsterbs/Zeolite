/// <reference lib="webworker" />

import { attemptDelivery, deliveryResponse, deliveryState, prepareDelivery, deliveryFailure, type DeliveryTransport, TransportDeliveryError } from "./delivery";
import { DIAG } from "./diag";
import { loadEnter, loadInflight, loadLeave } from "./loadstate";
import { transportState, waitForTransportState } from "./transport-lifecycle";
import {
  normalizeWispUrl,
  primaryWispOverrideValue,
  primaryWispUrl,
  setPrimaryWispOverride,
} from "./config";
import {
  fetch as zlCurlFetch,
  init as zlCurlInit,
  isConnectClassError,
  reset as zlCurlReset,
  setEngine,
  currentEngine,
  openWebSocket,
  altFetch as zlAltFetch,
  altRegister,
  altConfigured,
  altEndpoint,
  altReset as zlAltReset,
  setEpoxyUserAgent,
  setEpoxyIdentityVoice,
  epoxyIdentityVoiceOf,
  type TransportEngine,
} from "./libcurl-transport-vendored";
import { relayAvailable, relayFetch, relayHeaderDeadlineMs, RelayDeliveryUnknownError } from "./relayfetch";
import { materializeBlobBody } from "./transport-body";
import { uploadStreamingSupported } from "./libcurl-transport-vendored";

export { currentEngine, openWebSocket, altRegister, altConfigured, altEndpoint, setEpoxyUserAgent, setEpoxyIdentityVoice, epoxyIdentityVoiceOf, type TransportEngine };

/** Internal upstream transport contract (issue #84). */
export interface Transport {
  
  
  fetch(dest: string, init?: RequestInit, traceId?: string, opts?: { isolated?: boolean; priority?: "high" | "normal" }): Promise<Response>;
  
  
  ready(): Promise<void>;
  
  switchEngine(engine: TransportEngine): void;
}


export function initTransport(deps: { setDegraded: (reason: string) => void }): void {
  setDegradedImpl = deps.setDegraded;
}

let setDegradedImpl: (reason: string) => void = () => {};


export function setPrimaryWisp(url: string): boolean {
  const next = url === "" ? null : normalizeWispUrl(url);
  if (url !== "" && next === null) return false;
  if (next === primaryWispOverrideValue()) return true;
  setPrimaryWispOverride(next);
  curlReady = null;
  zlCurlReset();
  return true;
}


const ENGINE_CACHE = "zeolite-engine-v1";
const engineOrigin = (): string =>
  typeof self !== "undefined" && self.location ? self.location.origin : "http://zeolite.test";
let engineReadyPromise: Promise<void> | null = null;


export function engineReady(): Promise<void> {
  if (!engineReadyPromise) {
    engineReadyPromise = (async () => {
      try {
        const hit = await (
          await caches.open(ENGINE_CACHE)
        ).match(new Request(engineOrigin() + "/zl-engine-choice"));
        const eng = hit ? await hit.text() : "";
        if (eng === "libcurl" || eng === "epoxy") setEngine(eng);
      } catch {
        /* storage unavailable: the deployment default stays */
      }
    })();
  }
  return engineReadyPromise;
}

async function persistEngine(engine: TransportEngine): Promise<void> {
  try {
    await (
      await caches.open(ENGINE_CACHE)
    ).put(new Request(engineOrigin() + "/zl-engine-choice"), new Response(engine));
  } catch {
    
  }
}


let curlGeneration = 0;
let curlResetInflight: Promise<void> | null = null;
async function sharedCurlReset(gen: number): Promise<void> {
  if (gen !== curlGeneration) {
    /* a newer generation already reset: nothing to do */
    if (curlResetInflight) await curlResetInflight.catch(() => {});
    return;
  }
  if (curlResetInflight) return curlResetInflight;
  const p = (async () => {
    try {
      zlCurlReset();
      curlReady = null; // force re-init inside the next ensureCurl()
      curlGeneration++;
      connectClassClear();
      await ensureCurl();
    } finally {
      curlResetInflight = null;
    }
  })();
  curlResetInflight = p;
  await p;
}


let deferredCurlResetGen: number | null = null;
function scheduleCurlResetWhenIdle(gen: number): void {
  deferredCurlResetGen = gen;
  if (loadInflight() === 0) {
    deferredCurlResetGen = null;
    void sharedCurlReset(gen).catch(() => {});
    return;
  }
  DIAG.emit({
    category: "TRANSPORT",
    severity: "info",
    message: "deferred transport reset scheduled: failed request was not retried, in-flight requests still ride the client",
  });
}
function runDeferredCurlResetIfIdle(): void {
  if (deferredCurlResetGen === null || loadInflight() > 0) return;
  const gen = deferredCurlResetGen;
  deferredCurlResetGen = null;
  void sharedCurlReset(gen).catch(() => {});
}

let curlReady: Promise<void> | null = null;
async function ensureCurl(): Promise<void> {
  await engineReady(); // #390: replay the persisted choice before the first init
  if (!curlReady) {
    curlReady = zlCurlInit({ websocket: primaryWispUrl() }).catch((err) => {
      setDegradedImpl("libcurl transport: " + String(err));
      curlReady = null; // allow retry on next request
      DIAG.emit({
        category: "TRANSPORT",
        severity: "error",
        message: "libcurl transport init failed",
        technicalReason: String(err),
        url: primaryWispUrl(),
      });
      throw err;
    });
  }
  return curlReady;
}




let WISP_TTFB_DEADLINE_MS = 30_000;


export function parseTtfbDeadline(search: string): number | undefined {
  if (typeof search !== "string" || search === "") return undefined;
  const m = /(?:^|[?&])ttfb=(\d{3,5})(?:&|$)/.exec(search.startsWith("?") ? search.slice(1) : search);
  if (!m) return undefined;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n < 1000 || n > 30_000) return undefined;
  return n;
}
{
  
  const swSearch = (globalThis as { location?: { search?: string } }).location?.search;
  const seam = typeof swSearch === "string" ? parseTtfbDeadline(swSearch) : undefined;
  if (seam !== undefined) WISP_TTFB_DEADLINE_MS = seam;
}


const STALL_WINDOW_MS = 60_000;
const STALL_THRESHOLD = 3;
const COOLDOWN_MS = 60_000;
const stallTimes: number[] = [];
let cooldownUntil = 0;

function transportCooling(): boolean {
  return Date.now() < cooldownUntil;
}

function recordStall(): void {
  const now = Date.now();
  stallTimes.push(now);
  while (stallTimes.length > 0 && now - stallTimes[0] > STALL_WINDOW_MS) stallTimes.shift();
  if (stallTimes.length >= STALL_THRESHOLD && now >= cooldownUntil) {
    cooldownUntil = now + COOLDOWN_MS;
    DIAG.emit({
      category: "TRANSPORT",
      severity: "warning",
      message:
        "wisp stall storm: " +
        stallTimes.length +
        " stalls within " +
        STALL_WINDOW_MS / 1000 +
        "s; relay-first cooldown for " +
        COOLDOWN_MS / 1000 +
        "s",
      url: primaryWispUrl(),
    });
  }
}

function stallClear(): void {
  stallTimes.length = 0;
  cooldownUntil = 0;
}

/* #823: connect-class failure window. */
const CONNECT_CLASS_WINDOW_MS = 10_000;
const CONNECT_CLASS_DEAD_THRESHOLD = 3;
let connectClassGraceMs = 500;
const connectClassTimes: number[] = [];

function recordConnectClass(): number {
  const now = Date.now();
  connectClassTimes.push(now);
  while (connectClassTimes.length > 0 && now - connectClassTimes[0] > CONNECT_CLASS_WINDOW_MS) connectClassTimes.shift();
  return connectClassTimes.length;
}

function connectClassCount(): number {
  const now = Date.now();
  while (connectClassTimes.length > 0 && now - connectClassTimes[0] > CONNECT_CLASS_WINDOW_MS) connectClassTimes.shift();
  return connectClassTimes.length;
}

function connectClassClear(): void {
  connectClassTimes.length = 0;
}

/** Test seam for the grace window (production 500ms). */
export function connectClassGraceForTests(ms: number): void {
  connectClassGraceMs = ms;
}

let WISP_DISPATCH_WAIT_BUDGET_MS = 10_000;
const WISP_DISPATCH_CONCURRENCY = 128;
let dispatchInFlight = 0;


type DispatchPriority = "high" | "normal";

const dispatchWaitersHigh: Array<() => void> = [];
const dispatchWaiters: Array<() => void> = [];



interface DispatchTicket {
  held: boolean;
}
function acquireDispatchSlot(dest: string, traceId?: string, priority: DispatchPriority = "normal"): Promise<DispatchTicket> {
  if (dispatchInFlight < WISP_DISPATCH_CONCURRENCY) {
    dispatchInFlight++;
    return Promise.resolve({ held: true });
  }
  const queue = priority === "high" ? dispatchWaitersHigh : dispatchWaiters;
  return new Promise<DispatchTicket>((resolve) => {
    const timer = setTimeout(() => {
      const i = queue.indexOf(wake);
      if (i >= 0) queue.splice(i, 1);
      DIAG.emit({
        category: "TRANSPORT",
        severity: "warning",
        message: "dispatch gate wait budget exceeded; failing open",
        url: dest,
        traceId,
        requestId: traceId,
      });
      resolve({ held: false });
    }, WISP_DISPATCH_WAIT_BUDGET_MS);
    const wake = () => {
      clearTimeout(timer);
      resolve({ held: true });
    };
    queue.push(wake);
  });
}

function releaseDispatchSlot(ticket: DispatchTicket): void {
  if (!ticket.held) return; /* a fail-open request holds no slot */
  
  const next = dispatchWaitersHigh.shift() ?? dispatchWaiters.shift();
  if (next) {
    next(); /* the slot transfers to the woken waiter */
    return;
  }
  dispatchInFlight = Math.max(0, dispatchInFlight - 1);
}


export function transportResetForTests(deadlineMs: number, dispatchWaitBudgetMs?: number): void {
  WISP_TTFB_DEADLINE_MS = deadlineMs;
  if (dispatchWaitBudgetMs !== undefined) WISP_DISPATCH_WAIT_BUDGET_MS = dispatchWaitBudgetMs;
  stallTimes.length = 0;
  cooldownUntil = 0;
  dispatchInFlight = 0;
  dispatchWaiters.length = 0;
  dispatchWaitersHigh.length = 0;
  
  curlGeneration = 0;
  curlResetInflight = null;
  connectClassTimes.length = 0;
  connectClassGraceMs = 500;
  deferredCurlResetGen = null;
  altGeneration = 0;
  deferredAltResetGen = null;
}

export function wispCoolingForTests(): boolean {
  return transportCooling();
}


const WAIT_FOR_RECONNECT_MS = 10_000;

class WispStallError extends Error {}


const IDEMPOTENT_METHODS = new Set(["GET", "HEAD", "OPTIONS", "PUT", "DELETE", "TRACE"]);

function bodyReplayable(init?: RequestInit): boolean {
  const b = init?.body;
  if (b == null || typeof b === "string" || b instanceof URLSearchParams) return true;
  if (b instanceof ArrayBuffer || b instanceof Blob || ArrayBuffer.isView(b)) return true;
  return false; /* ReadableStream and anything else one-shot */
}


function deliveryCause(error: unknown): unknown {
  for (let i = 0; i < 8 && error instanceof TransportDeliveryError; i++) error = error.cause;
  return error;
}

function retryable(init: RequestInit | undefined, err: unknown): boolean {
  if (init?.signal?.aborted || (err instanceof Error && err.name === "AbortError") || !bodyReplayable(init)) return false;
  if (deliveryState(err) === "definitely-not-delivered") return true;
  return IDEMPOTENT_METHODS.has((init?.method ?? "GET").toUpperCase());
}

export { retryable as canReplayAfterFailure };


async function fetchWithDeadlineRaw(
  fetcher: (dest: string, init?: RequestInit) => Promise<Response>,
  dest: string,
  init: RequestInit | undefined,
): Promise<Response> {
  const ms = WISP_TTFB_DEADLINE_MS;
  const ctl = new AbortController();
  const forward = () => ctl.abort();
  init?.signal?.addEventListener("abort", forward, { once: true });
  if (init?.signal?.aborted) ctl.abort();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<Response>((resolve, reject) => {
      timer = setTimeout(() => {
        ctl.abort(); /* cancel the abandoned upstream fetch */
        reject(new WispStallError("wisp transport stall: no first byte within " + ms + "ms"));
      }, ms);
      fetcher(dest, { ...init, signal: ctl.signal }).then(
        (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        (err) => {
          clearTimeout(timer);
          reject(err);
        },
      );
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    init?.signal?.removeEventListener("abort", forward);
  }
}

async function fetchWithDeadline(
  fetcher: (dest: string, init?: RequestInit) => Promise<Response>,
  dest: string, init: RequestInit | undefined,
  transport: DeliveryTransport = "wisp", traceId?: string,
): Promise<Response> {
  if (init?.signal?.aborted) {
    return deliveryResponse(deliveryFailure(transport,
      init.signal.reason ?? new DOMException("aborted", "AbortError"), "definitely-not-delivered", traceId));
  }
  return deliveryResponse(await attemptDelivery(transport, () => fetchWithDeadlineRaw(fetcher, dest, init), traceId));
}


let wispMetricActive = 0;
let wispMetricPeak = 0;
let wispMetricCount = 0;
let wispMetricTotalMs = 0;

function startWispMetric(): number {
  wispMetricActive++;
  wispMetricPeak = Math.max(wispMetricPeak, wispMetricActive);
  return Date.now();
}

function finishWispMetric(started: number, succeeded: boolean): void {
  wispMetricActive--;
  if (!succeeded) return;
  wispMetricCount++;
  wispMetricTotalMs += Date.now() - started;
  if (wispMetricCount === 32) {
    DIAG.emit({
      category: "TRANSPORT",
      severity: "info",
      message:
        "Wisp sample: 32 successful fetches; peak pending=" + wispMetricPeak +
        "; mean request-to-headers=" + Math.round(wispMetricTotalMs / wispMetricCount) + "ms",
    });
    wispMetricCount = 0;
    wispMetricTotalMs = 0;
    wispMetricPeak = wispMetricActive;
  }
}


async function cooldownRelayFetch(
  dest: string,
  init: RequestInit | undefined,
  traceId?: string,
): Promise<Response | null> {
  
  const ctl = new AbortController();
  const relayHeaders = init?.headers instanceof Headers ? init.headers : new Headers(init?.headers);
  const bodyDeadline = relayHeaderDeadlineMs({ headers: relayHeaders, body: init?.body });
  const relayDeadline = bodyDeadline > 60_000 ? bodyDeadline : WISP_TTFB_DEADLINE_MS;
  const relayTimer = setTimeout(() => ctl.abort(), relayDeadline);
  const forward = () => ctl.abort();
  init?.signal?.addEventListener("abort", forward, { once: true });
  if (init?.signal?.aborted) ctl.abort();
  const relayInit = {
    method: init?.method ?? "GET",
    headers: relayHeaders,
    body: init?.body as string | ArrayBuffer | null | undefined,
    signal: ctl.signal,
  };
  try {
    return await relayFetch(dest, relayInit, traceId ?? "");
  } catch (err) {
    if (init?.signal?.aborted || err instanceof RelayDeliveryUnknownError) throw err;
    
    recordStall();
    if (!IDEMPOTENT_METHODS.has((init?.method ?? "GET").toUpperCase()))
      throw new RelayDeliveryUnknownError("relay delivery outcome unknown; request not retried: header deadline exceeded");
    throw new WispStallError(
      "relay transport stall: no first byte within " + relayDeadline + "ms",
    );
  } finally {
    clearTimeout(relayTimer);
    init?.signal?.removeEventListener("abort", forward);
  }
}
async function wispFetch(dest: string, init?: RequestInit, traceId?: string, opts?: { isolated?: boolean; priority?: DispatchPriority }): Promise<Response> {
  
  loadEnter(dest);
  try {
    
    if (transportCooling() && relayAvailable()) {
      const rr = await cooldownRelayFetch(dest, init, traceId);
      if (rr) return rr;
      DIAG.emit({
        category: "TRANSPORT",
        severity: "info",
        message: "cooldown relay could not carry this request; trying wisp",
        url: dest,
      });
    }
    
    if (transportState() === "dead") {
      await waitForTransportState("connected", WAIT_FOR_RECONNECT_MS);
    }
    await prepareDelivery("wisp", ensureCurl, traceId);
    
    if (!(currentEngine() === "libcurl" && uploadStreamingSupported())) {
      await materializeBlobBody(init ?? {});
    }
    /* #415: remember which client generation serves this request */
    const curlGen = curlGeneration;
    
    const ticket = await acquireDispatchSlot(dest, traceId, opts?.priority ?? "normal");
    
    if (!ticket.held && relayAvailable()) {
      const rr = await cooldownRelayFetch(dest, init, traceId);
      if (rr) {
        DIAG.emit({
          category: "TRANSPORT",
          severity: "info",
          message: "dispatch gate overflow rode the relay",
          url: dest,
          traceId,
          requestId: traceId,
        });
        return rr;
      }
      DIAG.emit({
        category: "TRANSPORT",
        severity: "info",
        message: "dispatch gate overflow: relay could not carry this request; trying wisp",
        url: dest,
      });
    }
    try {
      const started = startWispMetric();
      let succeeded = false;
      try {
        const resp = await fetchWithDeadline(zlCurlFetch, dest, init, "wisp", traceId);
        succeeded = true;
        
        stallClear();
        connectClassClear();
        return resp;
      } finally {
        finishWispMetric(started, succeeded);
      }
    } catch (err) {
      if (!isConnectClassError(deliveryCause(err)) && !(deliveryCause(err) instanceof WispStallError)) throw err;
      
      if (opts?.isolated) {
        scheduleCurlResetWhenIdle(curlGen);
        throw err;
      }
      
      if (!retryable(init, err)) {
        if (deliveryCause(err) instanceof WispStallError) recordStall();
        DIAG.emit({
          category: "TRANSPORT",
          severity: "warning",
          message: "transport failure not retried: non-idempotent method or one-shot body",
          technicalReason: String(err),
          url: dest,
        });
        scheduleCurlResetWhenIdle(curlGen);
        throw err;
      }
      const cause = deliveryCause(err);
      const isStall = cause instanceof WispStallError;
      if (isStall) recordStall(); else recordConnectClass();
      /* #823: grace window before reset when concurrent. */
      let isolate = false;
      if (!isStall && loadInflight() > 1) {
        await new Promise((r) => setTimeout(r, connectClassGraceMs));
        isolate = connectClassCount() < CONNECT_CLASS_DEAD_THRESHOLD && curlGeneration === curlGen;
      }
      if (isolate) {
        DIAG.emit({
          category: "TRANSPORT",
          severity: "info",
          message: "connect-class failure isolated to this stream (" + connectClassCount() + " in the window); retrying once on the same client, no shared reset (#823)",
          technicalReason: String(err),
          url: dest,
        });
      } else {
        DIAG.emit({
          category: "TRANSPORT",
          severity: "error",
          message: isStall
            ? "transport stall: no first byte within " + WISP_TTFB_DEADLINE_MS + "ms; reset, retrying once"
            : "transport failure; reset, retrying once on a fresh connection",
          technicalReason: String(err),
          url: primaryWispUrl(),
        });
        /* #415: one shared reset per generation. */
        await sharedCurlReset(curlGen);
      }
      
      if (transportCooling() && relayAvailable()) {
        const rr = await cooldownRelayFetch(dest, init, traceId);
        if (rr) return rr;
        DIAG.emit({
          category: "TRANSPORT",
          severity: "info",
          message: "cooldown relay could not carry the retry; trying wisp",
          url: dest,
        });
      }
      try {
        const retryStarted = startWispMetric();
        let retrySucceeded = false;
        try {
          const response = await fetchWithDeadline(zlCurlFetch, dest, init, "wisp", traceId);
          retrySucceeded = true;
          return response;
        } finally {
          finishWispMetric(retryStarted, retrySucceeded);
        }
      } catch (err2) {
        
        if (deliveryCause(err2) instanceof WispStallError) recordStall(); else recordConnectClass();
        throw err2;
      }
    } finally {
      releaseDispatchSlot(ticket);
    }
  } finally {
    loadLeave(dest);
    runDeferredCurlResetIfIdle();
  }
}

export const wispTransport: Transport = {
  fetch: wispFetch,
  ready: ensureCurl,
  switchEngine(engine) {
    setEngine(engine);
    curlReady = null; // force re-init inside the next ensureCurl()
    void persistEngine(engine); // #390: survive the next idle restart
  },
};



let altGeneration = 0;
async function sharedAltReset(gen: number): Promise<void> {
  if (gen !== altGeneration) return;
  // altReset is synchronous: bump before resetting so concurrent old
  
  altGeneration++;
  zlAltReset();
}


let deferredAltResetGen: number | null = null;
function scheduleAltResetWhenIdle(gen: number): void {
  deferredAltResetGen = gen;
  if (loadInflight() === 0) {
    deferredAltResetGen = null;
    void sharedAltReset(gen).catch(() => {});
    return;
  }
  DIAG.emit({
    category: "TRANSPORT",
    severity: "info",
    message: "deferred wisp-route reset scheduled: failed request was not retried, in-flight requests still ride the client",
  });
}
function runDeferredAltResetIfIdle(): void {
  if (deferredAltResetGen === null || loadInflight() > 0) return;
  const gen = deferredAltResetGen;
  deferredAltResetGen = null;
  void sharedAltReset(gen).catch(() => {});
}

export async function altWispFetch(dest: string, init?: RequestInit, traceId?: string): Promise<Response> {
  loadEnter(dest);
  
  const altGen = altGeneration;
  try {
    
    if (!(currentEngine() === "libcurl" && uploadStreamingSupported())) {
      await materializeBlobBody(init ?? {});
    }
    try {
      return await fetchWithDeadline(zlAltFetch, dest, init, "wisp-route", traceId);
    } catch (err) {
      if (!isConnectClassError(deliveryCause(err)) && !(deliveryCause(err) instanceof WispStallError)) throw err;
      /* #251: same retry-safety gate as the primary path */
      if (!retryable(init, err)) {
        DIAG.emit({
          category: "TRANSPORT",
          severity: "warning",
          message: "wisp-route failure not retried: non-idempotent method or one-shot body",
          technicalReason: String(err),
          url: dest,
        });
        scheduleAltResetWhenIdle(altGen);
        throw err;
      }
      DIAG.emit({
        category: "TRANSPORT",
        severity: "error",
        message:
          deliveryCause(err) instanceof WispStallError
            ? "wisp-route transport stall: no first byte within " + WISP_TTFB_DEADLINE_MS + "ms; reset, retrying once"
            : "wisp-route transport failure; reset, retrying once on a fresh connection",
        technicalReason: String(err),
        url: dest,
      });
      await sharedAltReset(altGen);
      return fetchWithDeadline(zlAltFetch, dest, init, "wisp-route", traceId);
    }
  } finally {
    loadLeave(dest);
    runDeferredAltResetIfIdle();
  }
}