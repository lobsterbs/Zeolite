/* #137: embedder relay for TLS-fingerprint-blocked hosts.

   duckduckgo.com-class hosts reject the wasm TLS ClientHello shapes
   at the handshake (libcurl: error 35 SSL connect; epoxy:
   UnexpectedEof) while native stacks from the same IP pass, so the
   transport itself is the block and per-site transport switching
   cannot fix it. When a policy rule routes a host to "relay", the
   engine asks the EMBEDDER origin to perform the fetch with its own
   network stack (native TLS, embedder-side SSRF validation) and
   streams the answer back over the port the embedder registered.

   Honesty rules that keep this a relay, not a second engine:
   - host-only channel: zl:relayRegister is a host control message,
     so the #41 sender gate already rejects proxied pages; page code
     can never register a relay port or drive embedder fetches.
   - the engine never fetches here: destination, method, headers and
     body cross to the embedder, and the SSRF judgment stays
     embedder-side by design.
   - response bodies stream over the port; request bodies use the
     existing bounded replay buffer at the upstream choke point.
   - ponytail: string/ArrayBuffer/File bodies; #556 relay follow-up:
     a File body (the OPFS replay spool) crosses by structured clone
     and the embedder carries it upstream with its own stack, so a
     spooled upload rides the relay at the spool cap instead of the
     8 MiB wisp-transport copy bound. A stream body still cannot
     ride the port, so such requests fall back to wisp.
   - the relay header deadline is bounded. Idempotent delivery may
     fall back (#382); unknown POST/PATCH delivery fails without
     replay (#442). Large/multipart uploads have a finite 10min bound. */

import { deliverySuccess, deliveryFailure, TransportDeliveryError, type DeliveryResult } from "./delivery";
import { DIAG } from "./diag";
import { isHostClient, type WinClient } from "./lifecycle";

type RelayMsg =
  | {
      type: "zl:relayHead";
      rid: number;
      status: number;
      statusText: string;
      headers: Array<[string, string]>;
      setCookies?: string[];
    }
  | { type: "zl:relayChunk"; rid: number; bytes: Uint8Array }
  | { type: "zl:relayEnd"; rid: number }
  /* #501: delivery is pre-dispatch evidence from the embedder relay;
     absent on legacy peers and post-dispatch faults, which stay
     delivery-unknown. */
  | { type: "zl:relayError"; rid: number; error: string; delivery?: "definitely-not-delivered" };

let hostPort: MessagePort | null = null;
let ridSeq = 0;
/* #681 follow-up: the LB embedder re-registers its relay every 15 s
   (keep-alive) plus on relayLost/controllerchange heals. An in-flight
   fetch can still be pumping chunks through the PREVIOUS port when
   the replacement lands in hostPort; without a strong reference the
   worker may collect the old port (and its entangled embedder twin)
   mid-body, killing the channel silently and parking the page as a
   white tab. Pin the most recent registered ports so replaced ports
   stay alive while their fetches drain; a genuinely dead channel is
   still converted to an honest error by the body-idle watchdog. */
const pinnedPorts: MessagePort[] = [];
const PINNED_PORT_LIMIT = 8;
const waiters = new Map<number, (m: RelayMsg) => void>();
/* #511: WebSocket-over-relay subscribers. The zl:ws* frames are
   typed and disjoint from fetch replies (the dispatch keys on the
   frame type first), so one port carries both traffics. */
const wsSubscribers: Array<(m: unknown) => void> = [];

export function relaySubscribe(fn: (m: unknown) => void): void {
  wsSubscribers.push(fn);
}

/** #511: post a ws frame on the CURRENT relay port; false when the
    channel is gone or dead, so the caller fails honestly. */
export function relaySendWs(msg: unknown): boolean {
  if (!hostPort) return false;
  try {
    hostPort.postMessage(msg);
    return true;
  } catch {
    return false;
  }
}

/* #354: a plain idle restart of the service worker drops the stored
   port, and controllerchange does not fire for it, so the embedder
   never learns. A relay-routed fetch that finds no channel now asks
   every window client to re-register (zl:relayLost broadcast) and
   waits once, bounded; the fallback stays honest when no embedder
   answers in time, and a 30s backoff keeps embedder-less realms
   from paying the wait on every fetch. */
let reRegisterWaiters: Array<() => void> = [];
let reRegisterBackoffUntil = 0;

/** Ask the embedder to re-register its relay port, then wait once,
    bounded. True when a port is registered (possibly by a concurrent
    wait), false on the deadline or during the backoff window. */
export async function requestRelayReRegister(deadlineMs: number, traceId: string, dest: string): Promise<boolean> {
  if (hostPort) return true;
  if (Date.now() < reRegisterBackoffUntil) return false;
  DIAG.emit({
    traceId,
    requestId: traceId,
    category: "TRANSPORT",
    cause: "proxy",
    severity: "warning",
    stage: "UPSTREAM_REQUEST",
    message: "relay channel lost (worker restart?): asking the embedder to re-register",
    url: dest,
  });
  try {
    const scope: {
      clients?: { matchAll(o: { type: string }): Promise<Array<{ url?: string; postMessage(m: unknown): void }>> };
    } = typeof self !== "undefined" ? (self as unknown as typeof scope) : (globalThis as unknown as typeof scope);
    const cs = (await scope.clients?.matchAll({ type: "window" })) ?? [];
    /* #464: host clients only - a proxied page cannot register the
       relay (the control gate), so the recovery signal holds the
       same host-only boundary as the #439 lifecycle broadcast. */
    for (const c of cs) {
      try {
        if (isHostClient(c as unknown as WinClient)) c.postMessage({ type: "zl:relayLost" });
      } catch {
        /* unparseable client URL: not a host */
      }
    }
  } catch {
    /* no clients API in this realm: the bounded wait below still applies */
  }
  const got = await new Promise<boolean>((resolve) => {
    /* #463: the deadline removes its own waiter - an expired
       registration request must not linger in worker memory for
       the worker lifetime. */
    const waiter = () => {
      if (t !== undefined) clearTimeout(t);
      resolve(true);
    };
    let t: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
      const i = reRegisterWaiters.indexOf(waiter);
      if (i >= 0) reRegisterWaiters.splice(i, 1);
      resolve(hostPort !== null);
    }, deadlineMs);
    reRegisterWaiters.push(waiter);
  });
  if (!got) reRegisterBackoffUntil = Date.now() + 30_000;
  return got;
}

/** Test seam: retained re-registration waiters (#463). */
export function reRegisterWaiterCount(): number {
  return reRegisterWaiters.length;
}

/* #391: the relay port, the embedder origin and the boot-page
   handshake state are worker memory; an idle restart drops them all
   and the embedder only re-arms on its own timer or when a relay
   fetch broadcasts zl:relayLost - which costs a 3s wait and can end
   in a 30s backoff (live-measured recovery: 33.9s). Asking every
   window client at worker start closes the gap before the first
   post-restart fetch: both the app page and the zlsw-register boot
   page re-register on this message. Harmless at first install -
   zero clients answer. */
export async function relayColdWake(): Promise<void> {
  try {
    const scope: {
      clients?: { matchAll(o: { type: string }): Promise<Array<{ url?: string; postMessage(m: unknown): void }>> };
    } = typeof self !== "undefined" ? (self as unknown as typeof scope) : (globalThis as unknown as typeof scope);
    const cs = (await scope.clients?.matchAll({ type: "window" })) ?? [];
    /* #464: host clients only - a proxied page cannot register the
       relay (the control gate), so the recovery signal holds the
       same host-only boundary as the #439 lifecycle broadcast. */
    for (const c of cs) {
      try {
        if (isHostClient(c as unknown as WinClient)) c.postMessage({ type: "zl:relayLost" });
      } catch {
        /* unparseable client URL: not a host */
      }
    }
  } catch {
    /* no clients API in this realm */
  }
}
/* Fires on every worker instance start (module eval), including the
   post-idle-restart wake the fetch handler runs on. */
if (typeof self !== "undefined") void relayColdWake();

/** Control-plane half of zl:relayRegister: remember the embedder's
    port and route its answers to the pending fetches. */
let hostCredits = false;

/** #623: subscribers told when a NEW relay port registers: the old
    registration era is over, so state riding its frames must be
    swept or it can never resolve. */
const reRegisterSubscribers: Array<() => void> = [];

export function relayOnReRegister(fn: () => void): void {
  reRegisterSubscribers.push(fn);
}

export function relayRegister(port: MessagePort, credits?: unknown): void {
  hostPort = port;
  /* #681 follow-up: keep a reference to the port beyond hostPort so a
     re-registration cannot orphan an in-flight fetch's channel. */
  pinnedPorts.push(port);
  if (pinnedPorts.length > PINNED_PORT_LIMIT) pinnedPorts.shift();
  /* #470: only an embedder that understands byte credits receives
     them; legacy registrations use the bounded non-cooperative queue. */
  hostCredits = credits === 1;
  /* #354: a pending channel-less relay fetch may be waiting for
     exactly this registration; wake it (bounded wait resolves true). */
  const ws = reRegisterWaiters;
  reRegisterWaiters = [];
  ws.forEach((w) => w());
  for (const s of [...reRegisterSubscribers]) s();
  port.onmessage = (ev: MessageEvent) => {
    const m = ev.data as RelayMsg;
    if (!m || typeof m.rid !== "number") return;
    /* #511: ws frames dispatch by type before the fetch waiter
       space; the frame sets are disjoint. */
    if (typeof (m as { type?: string }).type === "string" && (m as { type: string }).type.startsWith("zl:ws")) {
      for (const d of [...wsSubscribers]) d(m);
      return;
    }
    waiters.get(m.rid)?.(m);
  };
}

export function relayAvailable(): boolean {
  return hostPort !== null;
}

/* Test seam: drop the registered port so a test can exercise the
   no-relay paths in isolation; production never calls this. */
export function relayUnregisterForTests(): void {
  hostPort = null;
  hostCredits = false;
}

/** One relayed fetch, or null when the relay cannot carry it (no
    channel, untransportable body) so the caller falls back to wisp. */
/** Longest wait for the embedder's first answer on a relayed fetch. */
export const RELAY_HEADER_DEADLINE_MS = 60_000;
/* #681 follow-up (white ESTS authorize tabs): the header deadline
   bounds only the FIRST frame. Once a head is delivered, a channel
   that dies mid-body (embedder page frozen/closed, port collected at
   re-registration, pump loop killed) parks the body pull forever:
   the response has partial head bytes, so only the outer body-stall
   bound would fire much later, and the tab sits white with no DIAG
   evidence. Each body pull races a liveness deadline; a breach is an
   honest stream error plus a DIAG row, so every silent subclass dies
   visibly. Legit slow origins lose nothing: the outer body-stall
   bound already kills a body this idle. */
export const RELAY_BODY_IDLE_MS = 20_000;
export const RELAY_UPLOAD_HEADER_DEADLINE_MS = 600_000;
/** #470: bytes the SW grants a crediting embedder up front and back
    per drained chunk, so the producer can pace its reads. */
export const RELAY_CREDIT_BYTES = 2 * 1024 * 1024;
/** Upload time counts before response headers. Large buffered bodies
    and multipart uploads get a finite budget matching the host relay. */
export function relayHeaderDeadlineMs(init: { headers: Headers; body?: BodyInit | null }): number {
  const body = init.body;
  const size =
    typeof body === "string"
      ? body.length
      : body instanceof ArrayBuffer
        ? body.byteLength
        : body instanceof Blob
          ? body.size
          : 0;
  return body != null && (size > 512 * 1024 || /^multipart\/form-data\b/i.test(init.headers.get("content-type") ?? ""))
    ? RELAY_UPLOAD_HEADER_DEADLINE_MS : RELAY_HEADER_DEADLINE_MS;
}

export const RELAY_STALE_PROBE_MS = 6_000;
const STALE_LOOKUP_BOUND_MS = 1_500;
/** #558/#561: a registered port can outlive its embedder. A top-level
    escape (the accounts.google.com ServiceLogin frame-bust class)
    destroys the register page, so postMessage on the entangled port
    keeps succeeding silently and the fetch parks for the full header
    deadline with no host page left to ever answer. Past the stale
    probe bound with no first frame, look for any live host client:
    none means channel death (#382 breach class), so the port is
    dropped and the caller takes the honest fallback path. A live
    host client keeps the full header deadline (slow hosts still
    answer). */
/** True when any window client is an engine host page. A wedged or
    missing clients API answers true, fail-safe: the probe then never
    drops a channel it cannot inspect. */
async function anyHostClientAlive(): Promise<boolean> {
  const scope: {
    clients?: { matchAll(o: { type: string }): Promise<Array<{ url?: string }>> };
  } = typeof self !== "undefined" ? (self as unknown as typeof scope) : (globalThis as unknown as typeof scope);
  return await new Promise<boolean>((resolve) => {
    const t = setTimeout(() => resolve(true), STALE_LOOKUP_BOUND_MS);
    void (async () => {
      try {
        const api = scope.clients;
        if (!api || typeof api.matchAll !== "function") { clearTimeout(t); resolve(true); return; }
        const cs = (await api.matchAll({ type: "window" })) ?? [];
        for (const c of cs) {
          try {
            if (isHostClient(c as unknown as WinClient)) { clearTimeout(t); resolve(true); return; }
          } catch { /* unparseable client URL: not a host */ }
        }
        clearTimeout(t);
        resolve(false);
      } catch {
        clearTimeout(t);
        resolve(true);
      }
    })();
  });
}

/** Dispatch happened, so a POST/PATCH may already have succeeded.
    This terminal error prevents a second transport from duplicating it.
    #501: a relay error carrying pre-dispatch evidence bypasses this class
    and returns a replayable null fallback instead. */
export class RelayDeliveryUnknownError extends TransportDeliveryError {
  override name = "RelayDeliveryUnknownError";
  constructor(reason: string) { super("delivery-unknown", "relay", reason); }
}

/* #730 (2026-12-02 discriminator, samples 1 and 2): every subresource
   of a relay-routed page rides the embedder relay as one POST, and a
   browser-real page load (discord.com/login, live-measured: ~2,500
   rides, 4,700 HTTP 429s, 86 503s, login form at 136-166 s) bursts
   far past the relay endpoint's published bounds (48 concurrent
   connects, 600 connects per 10 s per client IP). The endpoint
   answered 429/503 and the embedder shell retried in a storm, so the
   page spent its load window in rate-limit retry loops instead of
   streaming assets. The engine now paces its own dispatches to sit
   under those bounds with headroom for the ws-relay rides and the
   shell's own retries: a FIFO queue bounds concurrent rides (server
   permit semantics: a slot frees at the first frame, where the
   endpoint's connect permit also frees) and a token bucket bounds
   the dispatch rate. A queued ride that never dispatches is honest
   pre-dispatch evidence: the caller falls back instead of parking,
   and no request is duplicated. */
export const RELAY_RIDE_MAX_CONCURRENT = 40;
export const RELAY_RIDE_TOKENS = 480;
const RELAY_RIDE_WINDOW_MS = 10_000;
const RELAY_RIDE_TOKEN_MS = RELAY_RIDE_WINDOW_MS / RELAY_RIDE_TOKENS;
/** Longest wait for a dispatch slot; a breach means the relay stayed
    saturated past a full page load's worth of rides. */
export const RELAY_QUEUE_DEADLINE_MS = 55_000;
let rideInflight = 0;
let rideTokens = RELAY_RIDE_TOKENS;
let rideTokensAt = Date.now();
let rideQueueTimer: ReturnType<typeof setTimeout> | undefined;
const rideQueue: Array<{ proceed: () => void; drop: () => void }> = [];

function rideRefill(now: number): void {
  const add = Math.floor((now - rideTokensAt) / RELAY_RIDE_TOKEN_MS);
  if (add > 0) {
    rideTokens = Math.min(RELAY_RIDE_TOKENS, rideTokens + add);
    rideTokensAt += add * RELAY_RIDE_TOKEN_MS;
  }
}

function ridePump(): void {
  while (rideQueue.length > 0 && rideInflight < RELAY_RIDE_MAX_CONCURRENT) {
    rideRefill(Date.now());
    if (rideTokens < 1) {
      if (rideQueueTimer === undefined) {
        const wait = Math.max(1, Math.ceil(RELAY_RIDE_TOKEN_MS - (Date.now() - rideTokensAt)));
        rideQueueTimer = setTimeout(() => {
          rideQueueTimer = undefined;
          ridePump();
        }, wait);
      }
      return;
    }
    rideTokens -= 1;
    rideInflight += 1;
    rideQueue.shift()!.proceed();
  }
}

/** #730: synchronous fast path: take a slot now when the gate is
    open, so the dispatch stays in the caller's turn and the request
    frame posts before relayFetch returns control. */
function rideTryAcquire(): boolean {
  rideRefill(Date.now());
  if (rideInflight < RELAY_RIDE_MAX_CONCURRENT && rideTokens >= 1) {
    rideTokens -= 1;
    rideInflight += 1;
    return true;
  }
  return false;
}

/** #730: take a dispatch slot, FIFO under the concurrency and rate
    bounds. False when the caller aborted or the queue deadline
    expired before the ride ever dispatched: pre-dispatch evidence. */
function rideAcquire(signal: AbortSignal | undefined, traceId: string, dest: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(ok);
    };
    const waiter = { proceed: () => finish(true), drop: () => finish(false) };
    const drop = () => {
      const i = rideQueue.indexOf(waiter);
      if (i >= 0) rideQueue.splice(i, 1);
      finish(false);
    };
    const onAbort = () => drop();
    const timer = setTimeout(() => {
      DIAG.emit({
        traceId,
        requestId: traceId,
        category: "TRANSPORT",
        cause: "proxy",
        severity: "warning",
        stage: "UPSTREAM_REQUEST",
        message: "relay ride queue deadline exceeded: relay saturated, fetch falls back (never dispatched)",
        url: dest,
      });
      drop();
    }, RELAY_QUEUE_DEADLINE_MS);
    signal?.addEventListener("abort", onAbort, { once: true });
    rideQueue.push(waiter);
    ridePump();
  });
}

/** #730: free a dispatch slot at the ride's first frame (or its
    terminal pre-frame outcome) and admit the next queued ride. */
function rideRelease(): void {
  rideInflight -= 1;
  ridePump();
}

/** Test seam: the #730 pacing state. */
export function relayRideStats(): { queued: number; inflight: number; tokens: number } {
  rideRefill(Date.now());
  return { queued: rideQueue.length, inflight: rideInflight, tokens: rideTokens };
}

/** Test seam: reset the #730 pacing state between cases. */
export function relayRideResetForTests(): void {
  rideInflight = 0;
  rideTokens = RELAY_RIDE_TOKENS;
  rideTokensAt = Date.now();
  if (rideQueueTimer !== undefined) {
    clearTimeout(rideQueueTimer);
    rideQueueTimer = undefined;
  }
  rideQueue.length = 0;
}

async function relayFetchRaw(
  dest: string,
  init: { method: string; headers: Headers; body?: BodyInit | null; signal?: AbortSignal },
  traceId: string,
  dispatched: { value: boolean },
): Promise<Response | null> {
  const port = hostPort;
  const crediting = hostCredits;
  if (!port) return null;
  const body = init.body;
  if (
    body !== undefined &&
    body !== null &&
    typeof body !== "string" &&
    !(body instanceof ArrayBuffer) &&
    !(body instanceof Blob)
  ) {
    /* #556 relay follow-up: a File/Blob body (the spooled replay
       source) rides the port by structured clone; every other
       non-string body still falls back to wisp as before. */
    return null;
  }
  /* #145: an aborted caller must not keep an embedder fetch alive.
     The abort rides both ways: the pending fetch (or body read)
     rejects with AbortError, and a zl:relayCancel frame tells the
     embedder to drop its /zlrelay connection, which drops the
     server-side upstream request instead of streaming it out. */
  const mayFallback = /^(GET|HEAD|OPTIONS|PUT|DELETE|TRACE)$/i.test(init.method);
  const failedAfterDispatch = (reason: string): null => {
    if (!mayFallback) throw new RelayDeliveryUnknownError("relay delivery outcome unknown; request not retried: " + reason);
    return null;
  };
  const signal = init.signal;
  const abortErr = () => {
    const e = new Error("The operation was aborted.");
    e.name = "AbortError";
    return e;
  };
  if (signal?.aborted) throw abortErr();
  /* #730: pace the dispatch under the relay endpoint's bounds; the
     common case takes a slot synchronously so the request frame still
     posts in the caller's turn, and a saturated gate queues FIFO. A
     ride that never dispatches is honest pre-dispatch evidence. */
  if (!rideTryAcquire() && !(await rideAcquire(signal, traceId, dest))) {
    if (signal?.aborted) throw abortErr();
    return null;
  }
  const rid = ++ridSeq;
  const queue: RelayMsg[] = [];
  let queuedBytes = 0;
  let terminal = false;
  let wake: (() => void) | null = null;
  let aborted = false;
  /* #644: a consumer that has shifted at least one chunk is a live
     drain, not a flood. A legacy (non-crediting) embedder pumps at
     network speed with no pacing, so a body larger than the byte
     bound (an over-cap script through boundedBody, a 2 MiB+ base.js)
     must be RETAINED for the drain, not cancelled: killing the stream
     here is exactly the mid-body death the YouTube repro pinned
     ("relay response queue limit exceeded" surfacing through the
     body-stall wrapper). The retention ceiling still bounds memory
     (32 MiB, the replay spool budget) and the frame bound still
     guards the zero-byte/control-frame flood it was written for. */
  let drainedChunks = 0;
  const RETAIN_BYTES = 32 * 1024 * 1024;
  const cancelUpstream = () => {
    try { port.postMessage({ type: "zl:relayCancel", rid }); } catch { /* dead port: local teardown must still run */ }
  };
  waiters.set(rid, (m) => {
    if (terminal) return;
    const invalidChunk = m.type === "zl:relayChunk" && !(m.bytes instanceof Uint8Array);
    const bytes = m.type === "zl:relayChunk" && !invalidChunk ? m.bytes.byteLength : 0;
    // Bound both payload memory and zero-byte/control frame floods, including
    // legacy peers that cannot participate in the credit protocol.
    const liveDrain = drainedChunks > 0;
    const byteCeiling = liveDrain ? RETAIN_BYTES : RELAY_CREDIT_BYTES * 2;
    const frameCeiling = liveDrain ? Infinity : 4096;
    if (invalidChunk || queuedBytes + bytes > byteCeiling || queue.length >= frameCeiling) {
      terminal = true;
      waiters.delete(rid);
      queue.length = 0;
      queuedBytes = 0;
      queue.push({ type: "zl:relayError", rid, error: invalidChunk ? "invalid relay chunk" : "relay response queue limit exceeded" });
      try { cancelUpstream(); } catch { /* local failure still wakes the reader */ }
    } else {
      queuedBytes += bytes;
      queue.push(m);
    }
    const w = wake;
    wake = null;
    w?.();
  });
  const onAbort = () => {
    if (aborted) return;
    aborted = true;
    queue.length = 0;
    queuedBytes = 0;
    cancelUpstream();
    waiters.delete(rid);
    const w = wake;
    wake = null;
    w?.();
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  const cleanup = () => {
    queue.length = 0;
    queuedBytes = 0;
    waiters.delete(rid);
    signal?.removeEventListener("abort", onAbort);
  };
  const shift = (): RelayMsg => {
    const m = queue.shift()!;
    if (m?.type === "zl:relayChunk") {
      queuedBytes -= m.bytes.byteLength;
      /* #644: a shifted chunk is the reader-drain proof that flips the
         queue bound from the flood kill to the live-drain retention. */
      drainedChunks++;
    }
    return m;
  };
  const take = (): Promise<RelayMsg> =>
    new Promise((resolve, reject) => {
      if (aborted) {
        reject(abortErr());
        return;
      }
      const m = shift();
      if (m) resolve(m);
      else wake = () => (aborted ? reject(abortErr()) : resolve(shift()));
    });
  try {
    dispatched.value = true;
    port.postMessage({
      type: "zl:fetchRelay",
      rid,
      dest,
      method: init.method,
      headers: Array.from(init.headers.entries()),
      body,
    });
    /* #470: the up-front credit grant; a non-crediting host never
       receives these frames. */
    if (crediting) port.postMessage({ type: "zl:relayCredit", rid, bytes: RELAY_CREDIT_BYTES });
  } catch (error) {
    rideRelease();
    cleanup();
    queue.length = 0;
    cancelUpstream();
    throw error;
  }
  /* Header deadline for every relayed fetch, subresources included.
     Without it a silent embedder (or a port it dropped without a
     close event) parks the request until the page gives up. #382:
     a breach is channel death, not a caller error: resolve null so
     idempotent callers can fall back to their secondary transport.
     Non-idempotent delivery outcomes fail terminally (#442).
     Cancel the embedder upstream like a caller abort. An undeclared
     long-poll that would answer beyond
     the bound dies here honestly - the bound is what keeps dead
     channels from parking pages forever (a per-site override is
     the ponytail ceiling). */
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const headerDeadline = new Promise<null>((resolve) => {
    deadline = setTimeout(() => {
      /* Resolve before aborting: onAbort wakes take(), and the
         first settled promise decides what the caller sees. */
      resolve(null);
      onAbort();
      DIAG.emit({
        requestId: traceId,
        traceId,
        category: "TRANSPORT",
        cause: "proxy",
        severity: "warning",
        stage: "UPSTREAM_REQUEST",
        message: mayFallback ? "relay header deadline exceeded: treated as a dead channel, caller falls back" :
          "relay header deadline exceeded: delivery outcome unknown; request not retried",
        url: dest,
      });
    }, relayHeaderDeadlineMs(init));
  });
  /* #558/#561: stale-channel probe. */
  let staleTimer: ReturnType<typeof setTimeout> | undefined;
  const staleProbe = new Promise<null>((resolve) => {
    staleTimer = setTimeout(async () => {
      if (hostPort !== null && hostPort !== port) return; /* newer registration owns the channel */
      if (await anyHostClientAlive()) return;
      if (hostPort !== port) return; /* re-registered while looking */
      DIAG.emit({
        requestId: traceId,
        traceId,
        category: "TRANSPORT",
        cause: "proxy",
        severity: "warning",
        stage: "UPSTREAM_REQUEST",
        message: "relay channel stale: no host client alive; port dropped, fetch falls back",
        url: dest,
      });
      hostPort = null;
      resolve(null);
    }, RELAY_STALE_PROBE_MS);
  });
  let first: RelayMsg | null;
  try {
    first = await Promise.race([take(), headerDeadline, staleProbe]);
  } catch (err) {
    cleanup();
    throw err;
  } finally {
    rideRelease();
    clearTimeout(deadline);
    clearTimeout(staleTimer);
  }
  if (!first) {
    cleanup();
    return failedAfterDispatch("header deadline exceeded");
  }
  if (first.type === "zl:relayError") {
    cleanup();
    DIAG.emit({
      traceId,
      requestId: traceId,
      category: "TRANSPORT",
      cause: "proxy",
      severity: "warning",
      stage: "UPSTREAM_REQUEST",
      message: "embedder relay failed: " + first.error,
      url: dest,
    });
    if (first.delivery === "definitely-not-delivered") {
      /* #501: the relay endpoint proved the upstream never received
         the request (rejected before dispatch), so the caller may
         replay it on the fallback transport even for a POST. */
      dispatched.value = false;
      return null;
    }
    return failedAfterDispatch(first.error);
  }
  if (first.type !== "zl:relayHead") {
    cleanup();
    DIAG.emit({
      traceId,
      requestId: traceId,
      category: "TRANSPORT",
      cause: "proxy",
      severity: "warning",
      stage: "UPSTREAM_REQUEST",
      message: "embedder relay protocol fault: " + first.type,
      url: dest,
    });
    cancelUpstream();
    return failedAfterDispatch("invalid relay response");
  }
  try {
    const h = new Headers();
    for (const [k, v] of first.headers) h.append(k, v);
    for (const c of first.setCookies ?? []) h.append("set-cookie", c);
    const nullBody = init.method.toUpperCase() === "HEAD" || first.status === 204 || first.status === 205 || first.status === 304;
    if (nullBody) {
      cleanup();
      queue.length = 0;
      queuedBytes = 0;
      cancelUpstream();
    }
    const stream = nullBody ? null : new ReadableStream<Uint8Array>({
      async pull(controller) {
        /* #681 follow-up: race the frame wait against the body-idle
           deadline, re-armed per pull: any gap longer than the bound
           means the channel died mid-body (port collected, page
           frozen, pump gone), so error the stream honestly instead of
           parking the page on a white tab. */
        let idleTimer: ReturnType<typeof setTimeout> | undefined;
        const idle = new Promise<"relay-body-idle">((resolve) => {
          idleTimer = setTimeout(() => resolve("relay-body-idle"), RELAY_BODY_IDLE_MS);
        });
        let m: RelayMsg | "relay-body-idle";
        try {
          m = await Promise.race([take(), idle]);
        } catch (err) {
          clearTimeout(idleTimer);
          cleanup();
          controller.error(err);
          return;
        }
        clearTimeout(idleTimer);
        if (m === "relay-body-idle") {
          const message = "relay body idle: no frames for " + RELAY_BODY_IDLE_MS + "ms; channel died mid-body";
          DIAG.emit({
            traceId,
            requestId: traceId,
            category: "TRANSPORT",
            cause: "proxy",
            severity: "warning",
            stage: "UPSTREAM_RESPONSE",
            message,
            url: dest,
          });
          cleanup();
          cancelUpstream();
          controller.error(new Error(message));
          return;
        }
        if (m.type === "zl:relayChunk") {
          controller.enqueue(m.bytes);
          /* #470: grant the drained bytes back so a crediting embedder
             can pace its reads. */
          if (crediting) {
            try { port.postMessage({ type: "zl:relayCredit", rid, bytes: m.bytes.byteLength }); }
            catch (error) { cleanup(); cancelUpstream(); controller.error(error); }
          }
          return;
        }
        cleanup();
        if (m.type === "zl:relayEnd") controller.close();
        else controller.error(new Error(m.type === "zl:relayError" ? m.error : "relay protocol fault"));
      },
      cancel() {
        onAbort();
        cleanup();
      },
    });
    const out = new Response(nullBody ? null : stream, {
      status: first.status,
      statusText: first.statusText,
      headers: h,
    });
    /* #10: Response construction drops set-cookie (forbidden
       response-header name), so the jar rawHeaders view carries the
       relayed cookies explicitly; the embedder edge already strips
       them from what the page can read. */
    (out as Response & { rawHeaders?: Array<[string, string]> }).rawHeaders = [
      ...first.headers,
      ...(first.setCookies ?? []).map((c): [string, string] => ["set-cookie", c]),
    ];
    return out;
  } catch (error) {
    cleanup();
    queue.length = 0;
    cancelUpstream();
    throw error;
  }
}
/** Internal typed result, including null/fallback paths. No relay write is
    declared undelivered after dispatch merely because the channel failed. */
export async function relayFetchResult(
  dest: string,
  init: { method: string; headers: Headers; body?: BodyInit | null; signal?: AbortSignal },
  traceId: string,
): Promise<DeliveryResult> {
  const dispatched = { value: false };
  try {
    const response = await relayFetchRaw(dest, init, traceId, dispatched);
    if (response) return deliverySuccess("relay", response, traceId);
    return deliveryFailure("relay", new Error(dispatched.value ? "relay response unavailable after dispatch" : "relay cannot carry request"),
      dispatched.value ? "delivery-unknown" : "definitely-not-delivered", traceId);
  } catch (cause) {
    return deliveryFailure("relay", cause, dispatched.value ? "delivery-unknown" : "definitely-not-delivered", traceId);
  }
}

/** Compatibility facade: preserve the Response/null contract and terminal
    non-idempotent/abort errors while using explicit evidence internally. */
export async function relayFetch(
  dest: string,
  init: { method: string; headers: Headers; body?: BodyInit | null; signal?: AbortSignal },
  traceId: string,
): Promise<Response | null> {
  if (init.signal?.aborted) throw init.signal.reason ?? new DOMException("aborted", "AbortError");
  const result = await relayFetchResult(dest, init, traceId);
  if (result.state === "delivered-response") return result.response;
  if (init.signal?.aborted || (result.cause instanceof Error && result.cause.name === "AbortError")) throw result.cause;
  if (result.state === "definitely-not-delivered" || /^(GET|HEAD|OPTIONS|PUT|DELETE|TRACE)$/i.test(init.method)) return null;
  if (result.cause instanceof RelayDeliveryUnknownError) throw result.cause;
  throw new RelayDeliveryUnknownError("relay delivery outcome unknown; request not retried");
}

/** Test seam for terminal cleanup, including synchronous port failures. */
export function relayPendingCount(): number { return waiters.size; }
