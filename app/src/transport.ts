/// <reference lib="webworker" />
/* Upstream transport seam (issue #84): the Wisp-over-libcurl client
   lifecycle (initialization, connect-class reset + single retry,
   engine selection) lives here so sw.ts depends on the Transport
   interface, not the vendored implementation surface. One
   implementation exists (Wisp v2.1, pinned); the interface documents
   the seam, it does not invite a second backend (#84 non-goals).
   WebSocket opening and the live engine name are re-exported through
   the same seam; WS bridging stays in sw.ts (#88). */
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
  /** Proxied fetch. Connect-class failures reset the client and
      retry at most once (issue #74 behavior, preserved verbatim). */
  /* #577: opts.isolated marks a request whose failure says nothing
     about the shared client (the ghostery list load): the wisp path
     fails it without the shared reset+retry and without storm
     accounting, so a dead or slow list origin cannot poison page
     traffic riding the same client. */
  fetch(dest: string, init?: RequestInit, traceId?: string, opts?: { isolated?: boolean; priority?: "high" | "normal" }): Promise<Response>;
  /* #226: traceId is diagnostic correlation for cooldown relay
     failures; absent means unattributed, never a crash. */
  /** Initialize the client (idempotent); rejects on init failure and
      allows a retry on the next call. */
  ready(): Promise<void>;
  /** Engine selection for the next initialization (zl:transport
      switch: select + invalidate the initialized client). */
  switchEngine(engine: TransportEngine): void;
}

/** SW-state seam (issue #84): the degraded flag stays in sw.ts
    (zl:ping reads it). Wired once by sw.ts at module eval. */
export function initTransport(deps: { setDegraded: (reason: string) => void }): void {
  setDegradedImpl = deps.setDegraded;
}

let setDegradedImpl: (reason: string) => void = () => {};

/* LobsterBrowse Settings: the embedder picks the primary wisp endpoint
   at runtime. "" restores the build-time endpoint. Returns false for an
   invalid non-empty URL (nothing changes). A real change drops the live
   libcurl client so the next request re-initializes on the new URL. */
export function setPrimaryWisp(url: string): boolean {
  const next = url === "" ? null : normalizeWispUrl(url);
  if (url !== "" && next === null) return false;
  if (next === primaryWispOverrideValue()) return true;
  setPrimaryWispOverride(next);
  curlReady = null;
  zlCurlReset();
  return true;
}

/* #390: the zl:transport choice must survive an idle worker restart.
   controllerchange never fires for an instance restart, so the
   embedder cannot re-send its toggle; without persistence the UI
   shows epoxy while the engine silently runs the deployment default.
   Same Cache API pattern as the route-shape restore; a write failure
   keeps the choice for this worker lifetime only. */
const ENGINE_CACHE = "zeolite-engine-v1";
const engineOrigin = (): string =>
  typeof self !== "undefined" && self.location ? self.location.origin : "http://zeolite.test";
let engineReadyPromise: Promise<void> | null = null;

/** Restore the persisted engine choice once per worker instance;
    safe to call from any seam, never throws. */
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
    /* storage unavailable: the choice lives for this worker lifetime */
  }
}

/* #415: a wedged singleton fans one connect-class failure across
   every concurrent request, and each one used to run its own
   reset+re-init (the chatgpt singleton-reset storm). The reset is
   shared per client generation: requests remember the generation
   that served them, the first failure of a generation runs the
   one reset, and later failures await it and retry on the fresh
   client. */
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
      await ensureCurl();
    } finally {
      curlResetInflight = null;
    }
  })();
  curlResetInflight = p;
  await p;
}

/* #514: a connect-class or stall failure that is not retried - an
   isolated list load (#577) or a non-idempotent request (#251) -
   used to leave the wedged singleton serving every later request
   (the redirect/RSPOOL cascades: after one such failure every
   following POST answered "Failed to fetch"). An immediate reset is
   not safe there - it would kill every in-flight page request -
   so the reset is deferred to the moment the last in-flight request
   leaves; with none in flight it runs now. */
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

/* Issue #74: a dead or never-opened wisp websocket is transport state,
   not a per-destination failure. Connect-class errors (libcurl error 55
   send / 56 receive on the dead socket, "websocket did not open" from
   either engine; error 52 is the #104 stale-connection empty reply,
   where an upstream that closed a pooled connection answers the
   reuse with nothing - the reset drops the connection cache so the
   one retry rides a fresh connection) reset the transport singleton
   and retry once before the 502 page reaches the user. #155: request.ts buffers a stream body once at its upstreamFetch
   choke point before it reaches here, so the retry replays a buffered
   body instead of dying on an already-consumed stream; each wispFetch
   call still retries at most once. */

/* Issue #99 class: the vendored request promise resolves when headers
   arrive, so a request that stalls before the first byte (a silently
   dropped wisp websocket, the class behind #99's mid-stream stalls
   and hanging subresources) never settles and the page spinner runs
   forever. Every fetch - navigation or subresource - now carries a
   first-byte deadline (same 30s budget as request.ts navigations). A
   stall is transport state exactly like a connect-class error: reset
   the singleton, retry once on a fresh connection, then fail
   honestly. #255: the deadline aborts the abandoned upstream fetch,
   so its answer is neither transferred nor served. */
let WISP_TTFB_DEADLINE_MS = 30_000;

/* Test seam for the #477 wedge class (see engine.ts swScriptUrl): the
   e2e shell registers the SW with a whitelisted ttfb query on the
   script URL so a wedged vendored request fails inside the harness
   case budget and the recorded reset/retry path runs. Clamped to
   [1000, 30000]; anything else (absent, non-numeric, out of range)
   keeps the production 30s default. Pure, unit-gated in
   __tests__/ttfb-seam.test.ts. */
export function parseTtfbDeadline(search: string): number | undefined {
  if (typeof search !== "string" || search === "") return undefined;
  const m = /(?:^|[?&])ttfb=(\d{3,5})(?:&|$)/.exec(search.startsWith("?") ? search.slice(1) : search);
  if (!m) return undefined;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n < 1000 || n > 30_000) return undefined;
  return n;
}
{
  /* The SW script URL is the only place the registration param is
     visible to the worker; jsdom/node tests have no matching search
     and keep the default. */
  const swSearch = (globalThis as { location?: { search?: string } }).location?.search;
  const seam = typeof swSearch === "string" ? parseTtfbDeadline(swSearch) : undefined;
  if (seam !== undefined) WISP_TTFB_DEADLINE_MS = seam;
}

/* 2026-10-11 YouTube-class stall storm (user diag): one wedged wisp
   socket makes every in-flight request eat the full 30s TTFB
   deadline, and each one resets and retries the same singleton, so a
   media-heavy page hangs in a reset storm instead of failing fast.
   After STALL_THRESHOLD stalls within STALL_WINDOW_MS the transport
   enters a cooldown: requests ride the embedder relay first when a
   channel is registered (#137) and otherwise still try wisp (a
   standalone embed has no relay; hard-failing would break it for the
   whole window). Any first-byte success clears the window and the
   cooldown: one delivered answer is evidence the socket is healthy
   again. The cooldown expires on its own. */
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
/* #733 (Discord login diag 2026-12-01): a first-load subresource
   burst - the Discord login page dispatches ~1000 wisp CONNECTs at
   once - wedges the public relay: the excess streams are silently
   never served, every one eats the full TTFB deadline, and the
   honest 502s kill page chunks the site loader never retries, so
   the app never boots. #730 gates large buffered READS; nothing
   bounds the dispatch itself. Gate it the same way: a bounded
   number of wisp dispatches ride at a time, waiters queue FIFO,
   and a waiter past its budget fails open - the gate can slow a
   burst, never deadlock one. The TTFB deadline starts after the
   slot is acquired, so queue wait never eats the upstream
   budget. */
let WISP_DISPATCH_WAIT_BUDGET_MS = 10_000;
const WISP_DISPATCH_CONCURRENCY = 128;
let dispatchInFlight = 0;

/* #730 perf pass: two-tier waiter queues. A critical request (document,
   script, style - the bytes the page cannot paint without) wakes ahead
   of a normal one (telemetry, beacons, late images) when a slot frees,
   so the critical path is not stuck behind a burst's worth of analytics
   during a first load. FIFO within each tier; the fail-open wait budget
   still bounds every waiter, so a sustained critical burst cannot
   starve normal traffic past the budget. */
type DispatchPriority = "high" | "normal";

const dispatchWaitersHigh: Array<() => void> = [];
const dispatchWaiters: Array<() => void> = [];

/* Slot accounting: the immediate branch below owns the ONLY
   increment. A queued waiter must NOT increment on resolve: when
   releaseDispatchSlot wakes it, the slot has already been transferred
   (no decrement happened), and when its budget expires it failed open
   and holds no slot at all. Incrementing on either path permanently
   inflated dispatchInFlight past the cap after ~128 handoffs or
   fail-opens, wedging the gate for the rest of the worker's life - every
   later request paid the full wait budget (live symptom 2026-12-02:
   google.com first load and the sign-in navigation stalled on engine
   3.4.33). */
/* #730/#733 residual: the ticket records whether the request left
   the gate holding a slot. A fail-open waiter holds none, so its
   release must be a no-op - releasing unconditionally handed the
   next waiter a phantom slot (over-admitting past the cap) or
   decremented the counter while the real holders still ran. */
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
  /* critical tier first; the wait budget fail-open bounds any starvation */
  const next = dispatchWaitersHigh.shift() ?? dispatchWaiters.shift();
  if (next) {
    next(); /* the slot transfers to the woken waiter */
    return;
  }
  dispatchInFlight = Math.max(0, dispatchInFlight - 1);
}

/* Test hooks: the deadline is the production value, tests shrink it
   and reset the storm state between cases. */
export function transportResetForTests(deadlineMs: number, dispatchWaitBudgetMs?: number): void {
  WISP_TTFB_DEADLINE_MS = deadlineMs;
  if (dispatchWaitBudgetMs !== undefined) WISP_DISPATCH_WAIT_BUDGET_MS = dispatchWaitBudgetMs;
  stallTimes.length = 0;
  cooldownUntil = 0;
  dispatchInFlight = 0;
  dispatchWaiters.length = 0;
  dispatchWaitersHigh.length = 0;
  /* #415: zero the reset generations and any pending shared reset */
  curlGeneration = 0;
  curlResetInflight = null;
  deferredCurlResetGen = null;
  altGeneration = 0;
  deferredAltResetGen = null;
}

export function wispCoolingForTests(): boolean {
  return transportCooling();
}

/* #119: how long a request that arrives while the transport is
   known-dead waits for the reconnect before proceeding on the
   normal path. Bounded: a timeout is not an error, ensureCurl()
   below still runs and fails honestly if the transport is gone. */
const WAIT_FOR_RECONNECT_MS = 10_000;

class WispStallError extends Error {}

/* #251: the automatic reset+retry only rides methods that are safe
   to send twice, and only bodies that can be replayed after a
   reset. A non-idempotent method or a one-shot (stream) body fails
   honestly on the first error instead of the retry duplicating a
   side effect or dying on an already-consumed stream.
   Transport error text cannot prove that a request was never sent.
   Non-idempotent requests therefore remain terminal after dispatch. request.ts buffers stream bodies once at its
   upstreamFetch choke point (#155), so real traffic arrives here
   replayable; a bare stream means a caller that bypassed that
   seam. */
const IDEMPOTENT_METHODS = new Set(["GET", "HEAD", "OPTIONS", "PUT", "DELETE", "TRACE"]);

function bodyReplayable(init?: RequestInit): boolean {
  const b = init?.body;
  if (b == null || typeof b === "string" || b instanceof URLSearchParams) return true;
  if (b instanceof ArrayBuffer || b instanceof Blob || ArrayBuffer.isView(b)) return true;
  return false; /* ReadableStream and anything else one-shot */
}

/** Wrapped evidence must not hide stall/connect classes from recovery health
    accounting. This unwrap is never used as proof of non-delivery. */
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

/* #255: the deadline still races the fetch promise (a transport
   that ignores its abort signal must still fail on time), and
   additionally aborts the abandoned upstream fetch through the
   signal the vendored request accepts, so a stalled transfer stops
   consuming the socket instead of running to completion with its
   answer dropped. The caller's signal is composed in: a caller
   abort stays an honest AbortError, only the deadline surfaces as
   a stall. Replaces the old promise-race withDeadline, which left
   the abandoned fetch running. */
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

/* Measure successful requests from transport dispatch until headers.
   Keep this synchronous at the call site so instrumentation does not
   add another promise layer to the request/retry path. */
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

/* #733: the cooldown relay arm, shared by the head of wispFetch and
   the post-reset retry (which used to call the wisp fetcher
   directly, riding the wedged socket the storm detector had just
   flagged). Returns the served response, or null when the relay
   cannot carry the request (the caller falls through to wisp
   honestly). A relay stall, abort, or unknown-delivery throws with
   the contract the head of wispFetch always had. */
async function cooldownRelayFetch(
  dest: string,
  init: RequestInit | undefined,
  traceId?: string,
): Promise<Response | null> {
  /* #261: relayFetch deliberately has no clock of its own, so
     the first-byte deadline is applied HERE: an embedder that
     never answers must not hang the request, and the abort
     cancels the embedder upstream fetch (zl:relayCancel)
     instead of streaming an answer nobody waits for. A
     caller abort stays an honest AbortError; only the
     deadline surfaces as a stall. */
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
    /* #400: a stall on the relay arm counts for the storm detector
       too. Without this, stalls seen while the cooldown was active
       never refreshed the window, so a wedged relay looked
       healthy the moment the cooldown expired. */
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
  /* Loading-indicator accounting (zl:loadState): the transport seam
     is the one place every upstream request passes through, so the
     in-flight counter rides it; the finally covers every settle
     path (success, honest failure, retry). */
  loadEnter(dest);
  try {
    /* Stall-storm cooldown: prefer the embedder relay while the wisp
       socket is known to wedge; without a channel (or for a body the
       relay cannot carry) fall through to the wisp path honestly. */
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
    /* #119: the lifecycle machine (not the dead-but-present client)
       owns the answer to whether the transport is alive. A request
       landing in the dead window waits for the reconnect instead of
       racing it. */
    if (transportState() === "dead") {
      await waitForTransportState("connected", WAIT_FOR_RECONNECT_MS);
    }
    await prepareDelivery("wisp", ensureCurl, traceId);
    /* #556: a Blob/File body never reaches the vendored artifact (it
       refuses File bodies and full-buffers what it carries into the
       wasm heap); one bounded copy here, honest over the measured
       bound. With the fork's streaming upload seam (#556) the libcurl
       engine streams Blob bodies through the wasm read callback
       instead, so the bound applies only when the seam is absent (or
       the epoxy engine is selected: it has no upload seam). The
       cooldown relay arm above already carried File bodies across the
       port when a channel existed. */
    if (!(currentEngine() === "libcurl" && uploadStreamingSupported())) {
      await materializeBlobBody(init ?? {});
    }
    /* #415: remember which client generation serves this request */
    const curlGen = curlGeneration;
    /* #733: one dispatch slot spans the attempt and its reset+retry,
       so the retry adds no await hop to the recovery chain (the #415
       tests drain a fixed microtask budget) and the reset window
       never holds two slots. */
    const ticket = await acquireDispatchSlot(dest, traceId, opts?.priority ?? "normal");
    /* #730/#733 residual (live probe 2026-12-02: discord.com/login
       form at ~111s on 3.4.33 + the leak fix): a sustained first-load
       burst still re-wedged the wisp - every queued waiter failed
       open after the budget and piled onto the socket at once, the
       pre-gate wedge shape delayed by the wait. A fail-open waiter
       now rides the embedder relay when one is registered (the
       relay lane measured ~260 req/s sustained against the wedged
       wisp's ~10-25); without a channel it still fails open to the
       wisp honestly, so standalone embeds keep the old behavior.
       This sits before the attempt try on purpose: a relay error
       must propagate honestly, not trigger the shared wisp
       reset+retry. */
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
        /* A first-byte success is evidence the socket is healthy:
           clear the storm window and any cooldown. */
        stallClear();
        return resp;
      } finally {
        finishWispMetric(started, succeeded);
      }
    } catch (err) {
      if (!isConnectClassError(deliveryCause(err)) && !(deliveryCause(err) instanceof WispStallError)) throw err;
      /* #577: an isolated request fails alone. The shared reset would
         kill every in-flight page request on the same client when a
         list origin is unreachable (SSL/connect failures), and its
         stall would feed the page-storm detector: neither is page
         evidence. The list load owns its own backoff. */
      if (opts?.isolated) {
        scheduleCurlResetWhenIdle(curlGen);
        throw err;
      }
      /* #251: a non-idempotent method or a one-shot body must not
         ride the reset+retry: the side effect may already have
         happened upstream. Record the stall for the storm detector
         and fail honestly. */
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
      if (deliveryCause(err) instanceof WispStallError) recordStall();
      DIAG.emit({
        category: "TRANSPORT",
        severity: "error",
        message:
          deliveryCause(err) instanceof WispStallError
            ? "transport stall: no first byte within " + WISP_TTFB_DEADLINE_MS + "ms; reset, retrying once"
            : "transport failure; reset, retrying once on a fresh connection",
        technicalReason: String(err),
        url: primaryWispUrl(),
      });
      /* #415: one shared reset per generation, not one per failure */
      await sharedCurlReset(curlGen);
      /* #733: the retry honors the cooldown it probably just
         armed: relay-first while the storm detector holds and a
         channel is registered, exactly like the head of
         wispFetch. Calling the wisp fetcher directly here sent
         the whole retry band back onto the socket the storm
         had just flagged. */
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
        /* #226: a stall on the fresh connection is the strongest
           evidence the socket is wedged; count it before rethrowing
           so the storm detector does not undercount. */
        if (deliveryCause(err2) instanceof WispStallError) recordStall();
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

/* #168: policy route "wisp". Mirrors the primary wispFetch contract:
   first-byte deadline, connect-class reset + single retry, loading
   accounting. Deliberately no stall-storm cooldown (that state
   tracks the primary endpoint's health) and no lifecycle machine
   (transport-lifecycle owns the primary only). */
/* #415: the same shared-reset contract for the policy wisp route:
   one reset per alt-client generation; a late failure from an old
   generation rides the already-reset client. */
let altGeneration = 0;
async function sharedAltReset(gen: number): Promise<void> {
  if (gen !== altGeneration) return;
  // altReset is synchronous: bump before resetting so concurrent old
  // failures share the replacement, with no resolved promise to retain.
  altGeneration++;
  zlAltReset();
}

/* #514 (policy wisp route): the same deferred reset for the alt
   client. A non-idempotent failure on the alt route must not leave
   the wedged alt singleton serving later policy requests. */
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
  /* #415: remember which alt client generation serves this request */
  const altGen = altGeneration;
  try {
    /* #556: same Blob-body bound as the primary wisp path; the fork's
       streaming upload seam (#556) lifts it for the libcurl engine. */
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