

import { deliverySuccess, deliveryFailure, TransportDeliveryError, type DeliveryResult } from "./delivery";
import { DIAG } from "./diag";
import { decodeTransportResponse } from "./transport-body";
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
  
  | { type: "zl:relayError"; rid: number; error: string; delivery?: "definitely-not-delivered" };

let hostPort: MessagePort | null = null;
let ridSeq = 0;

const pinnedPorts: MessagePort[] = [];
const PINNED_PORT_LIMIT = 8;
const waiters = new Map<number, (m: RelayMsg) => void>();

const wsSubscribers: Array<(m: unknown) => void> = [];

export function relaySubscribe(fn: (m: unknown) => void): void {
  wsSubscribers.push(fn);
}


export function relaySendWs(msg: unknown): boolean {
  if (!hostPort) return false;
  try {
    hostPort.postMessage(msg);
    return true;
  } catch {
    return false;
  }
}


let reRegisterWaiters: Array<() => void> = [];
let reRegisterBackoffUntil = 0;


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
    
    for (const c of cs) {
      try {
        if (isHostClient(c as unknown as WinClient)) c.postMessage({ type: "zl:relayLost" });
      } catch {
        /* unparseable client URL: not a host */
      }
    }
  } catch {
    
  }
  const got = await new Promise<boolean>((resolve) => {
    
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


export async function relayColdWake(): Promise<void> {
  try {
    const scope: {
      clients?: { matchAll(o: { type: string }): Promise<Array<{ url?: string; postMessage(m: unknown): void }>> };
    } = typeof self !== "undefined" ? (self as unknown as typeof scope) : (globalThis as unknown as typeof scope);
    const cs = (await scope.clients?.matchAll({ type: "window" })) ?? [];
    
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

if (typeof self !== "undefined") void relayColdWake();


let hostCredits = false;


const reRegisterSubscribers: Array<() => void> = [];

export function relayOnReRegister(fn: () => void): void {
  reRegisterSubscribers.push(fn);
}

export function relayRegister(port: MessagePort, credits?: unknown): void {
  hostPort = port;
  
  pinnedPorts.push(port);
  if (pinnedPorts.length > PINNED_PORT_LIMIT) pinnedPorts.shift();
  
  hostCredits = credits === 1;
  
  const ws = reRegisterWaiters;
  reRegisterWaiters = [];
  ws.forEach((w) => w());
  for (const s of [...reRegisterSubscribers]) s();
  port.onmessage = (ev: MessageEvent) => {
    const m = ev.data as RelayMsg;
    if (!m || typeof m.rid !== "number") return;
    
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


export function relayUnregisterForTests(): void {
  hostPort = null;
  hostCredits = false;
}



export const RELAY_HEADER_DEADLINE_MS = 60_000;

export const RELAY_BODY_IDLE_MS = 20_000;
export const RELAY_UPLOAD_HEADER_DEADLINE_MS = 600_000;

export const RELAY_CREDIT_BYTES = 2 * 1024 * 1024;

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


export class RelayDeliveryUnknownError extends TransportDeliveryError {
  override name = "RelayDeliveryUnknownError";
  constructor(reason: string) { super("delivery-unknown", "relay", reason); }
}


export const RELAY_RIDE_MAX_CONCURRENT = 40;
export const RELAY_RIDE_TOKENS = 480;
const RELAY_RIDE_WINDOW_MS = 10_000;
const RELAY_RIDE_TOKEN_MS = RELAY_RIDE_WINDOW_MS / RELAY_RIDE_TOKENS;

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


function rideTryAcquire(): boolean {
  rideRefill(Date.now());
  if (rideInflight < RELAY_RIDE_MAX_CONCURRENT && rideTokens >= 1) {
    rideTokens -= 1;
    rideInflight += 1;
    return true;
  }
  return false;
}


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


function rideRelease(): void {
  rideInflight -= 1;
  ridePump();
}

/** Test seam: the #730 pacing state. */
export function relayRideStats(): { queued: number; inflight: number; tokens: number } {
  rideRefill(Date.now());
  return { queued: rideQueue.length, inflight: rideInflight, tokens: rideTokens };
}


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
    
    return null;
  }
  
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
    
    if (crediting) port.postMessage({ type: "zl:relayCredit", rid, bytes: RELAY_CREDIT_BYTES });
  } catch (error) {
    rideRelease();
    cleanup();
    queue.length = 0;
    cancelUpstream();
    throw error;
  }
  
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const headerDeadline = new Promise<null>((resolve) => {
    deadline = setTimeout(() => {
      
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
    
    (out as Response & { rawHeaders?: Array<[string, string]> }).rawHeaders = [
      ...first.headers,
      ...(first.setCookies ?? []).map((c): [string, string] => ["set-cookie", c]),
    ];
    return decodeTransportResponse(out);
  } catch (error) {
    cleanup();
    queue.length = 0;
    cancelUpstream();
    throw error;
  }
}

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


export function relayPendingCount(): number { return waiters.size; }
