

export type DiagSeverity = "info" | "warning" | "error" | "critical";

export type DiagCategory =
  | "TRANSPORT"
  | "UPSTREAM"
  | "REWRITE"
  | "RUNTIME"
  | "NAVIGATION"
  | "STORAGE"
  | "WEBSOCKET"
  | "SERVICE_WORKER"
  | "CORS"
  | "CSP"
  | "COOKIE"
  | "EXTENSION"
  | "BROWSER_API"
  | "PARSER"
  | "TIMEOUT"
  | "BLOCKED"
  | "CHALLENGE"
  | "UNSUPPORTED"
  | "UNKNOWN";


export type DiagCause =
  | "failure"
  | "unsupported"
  | "blocked"
  | "upstream"
  | "proxy"
  | "rewrite"
  | "browser_limit"
  | "extension"
  | "challenge"
  | "unknown";


export type DiagStage =
  | "REQUEST_CREATED"
  | "REQUEST_INTERCEPTED"
  | "UPSTREAM_REQUEST"
  | "UPSTREAM_RESPONSE"
  | "RESPONSE_RECEIVED"
  | "REWRITE_STARTED"
  | "REWRITE_COMPLETED"
  | "REWRITE_FAILED"
  | "RUNTIME_INJECTION"
  | "SCRIPT_EXECUTION"
  | "DOWNSTREAM_REQUEST"
  | "TRANSPORT_FALLBACK"
  | "REDIRECT_HOP"
  | "REDIRECTED"
  
  | "REDIRECT_REANCHOR"
  | "PINNED_SCRIPT"
  | "ADAPTIVE_RECOVERY"
  
  | "RAW_BODY_CAP"
  
  | "WS_OPEN"
  | "WS_CLOSE"
  | "WS_ERROR"
  
  | "CHALLENGE_ZONE_RELABEL"
  
  | "CHALLENGE_FIREWALL"
  
  | "CHALLENGE_ZONE_LABEL"
  
  | "CHALLENGE_LOOP"
  
  | "SITE_LITERAL_OFF";

export type DiagDeliveryState =
  | "definitely-not-delivered"
  | "delivered-response"
  | "delivery-unknown";
export type DiagDeliveryTransport = "wisp" | "wisp-route" | "relay";

export interface DiagEvent {
  /** Browser-owned source client, assigned at interception. */
  clientId?: string;
  seq: number;
  ts: number;
  category: DiagCategory;
  severity: DiagSeverity;
  message: string;
  technicalReason?: string;
  stage?: DiagStage;
  cause?: DiagCause;
  url?: string;
  traceId?: string;
  requestId?: string;
  
  deliveryState?: DiagDeliveryState;
  deliveryTransport?: DiagDeliveryTransport;
  stack?: string;
}

export interface DiagSnapshot {
  events: DiagEvent[];
  lastSeq: number;
  /** #822: info rows demoted to a counter under load. */
  demotedInfo: number;
}

const EVENT_LIMIT = 512;
const TRACE_LIMIT = 256;

const events: DiagEvent[] = [];

const KEPT_LIMIT = 256;
const kept: DiagEvent[] = [];
let diagSeq = 0;
let demotedInfo = 0;
let winStart = 0;
let winCount = 0;

const traceIndex = new Map<string, number>();
const traceClients = new Map<string, string>();
export function traceClient(id?: string): string | undefined { return id ? traceClients.get(id) : undefined; }

let traceCounter = 0;


export function classifyStageFailure(stage: DiagStage): {
  category: DiagCategory;
  cause: DiagCause;
} {
  if (stage.startsWith("REWRITE") || stage === "RAW_BODY_CAP") return { category: "REWRITE", cause: "rewrite" };
  if (stage === "REQUEST_CREATED" || stage === "REQUEST_INTERCEPTED") return { category: "TRANSPORT", cause: "proxy" };
  return { category: "TRANSPORT", cause: "upstream" };
}

import { activeSeam } from "./seam";


export function redactSecrets(s: string): string {
  const w = activeSeam();
  if (w) {
    try {
      return w.redactSecrets(s);
    } catch {
      
    }
  }
  
  if (s.length > 4096) s = s.slice(0, 4096) + "[truncated]";
  return s
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, "$1[redacted]@")
    .replace(/([?&#](?:code|state|nonce|code_verifier|id_token|access_token|refresh_token|session_token|credential|g-recaptcha-response|h-captcha-response|cf-turnstile-response)=)[^&#\s]*/gi, "$1[redacted]")
    // Match the whole authorization value: redacting only the word
    // "Bearer" would leave its actual credential in diagnostic text.
    .replace(/(authorization["'\s:=]+)(?:bearer|basic)\s+\S+/gi, "$1[redacted]")
    
    .replace(/(authorization["'\s:=]+)\S+(?:\s+\S+)?/gi, "$1[redacted]")
    
    
    .replace(/(cookie["'\s:=]+)[^\r\n]*/gi, "$1[redacted]")
    .replace(/((?:bearer|basic)\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[redacted]")
    .replace(/((?:token|password|secret|api[_-]?key)["'\s:=]+)([^&\s;]+)/gi, "$1[redacted]");
}

const pullOpt = (v: string | undefined): string | undefined =>
  v === undefined || v === "" ? undefined : redactSecrets(v);

/* #822: every pull path redacts here; the ring stores raw. */
export function redactDiagEvent(e: DiagEvent): DiagEvent {
  return {
    ...e,
    message: redactSecrets(e.message),
    technicalReason: pullOpt(e.technicalReason),
    url: pullOpt(e.url),
    stack: pullOpt(e.stack),
  };
}

class Diag {
  
  trace(clientId?: string): string {
    traceCounter++;
    const id = "zl-t" + Date.now().toString(36) + "-" + traceCounter.toString(36);
    if (clientId) {
      traceClients.set(id, clientId);
      if (traceClients.size > EVENT_LIMIT) traceClients.delete(traceClients.keys().next().value!);
    }
    return id;
  }

  
  emit(e: Omit<DiagEvent, "seq" | "ts">): void {
    try {
      const str = (v: unknown): string => (typeof v === "string" ? v : String(v));
      const raw = (v: unknown): string | undefined => (v === undefined || v === null || v === "" ? undefined : str(v));
      const now = Date.now();
      if (now - winStart >= 1000) {
        winStart = now;
        winCount = 0;
      }
      winCount++;
      const ev: DiagEvent = {
        ...e,
        clientId: traceClient(e.traceId) ?? e.clientId,
        ts: now,
        seq: ++diagSeq,
        message: str(e.message),
        technicalReason: raw(e.technicalReason),
        url: raw(e.url),
        stack: raw(e.stack),
      };
      /* #822: under load, hot-path info rows demote to a counter; warning
         and above are never demoted. */
      if (ev.severity === "info" && (events.length >= EVENT_LIMIT - 32 || winCount > 240)) {
        demotedInfo++;
        return;
      }
      events.push(ev);
      if (events.length > EVENT_LIMIT) events.shift();
      if (ev.severity !== "info") {
        kept.push(ev);
        if (kept.length > KEPT_LIMIT) kept.shift();
      }
      if (ev.traceId) {
        traceIndex.set(ev.traceId, ev.seq);
        if (traceIndex.size > TRACE_LIMIT) {
          const first = traceIndex.keys().next();
          if (!first.done) traceIndex.delete(first.value);
        }
      }
    } catch {
      /* swallowed on purpose: see above */
    }
  }

  /** Record a successful lifecycle step (info severity). */
  stage(
    traceId: string,
    stage: DiagStage,
    extra?: { url?: string; message?: string; category?: DiagCategory },
  ): void {
    this.emit({
      traceId,
      requestId: traceId,
      stage,
      category: extra?.category ?? "TRANSPORT",
      severity: "info",
      message: extra?.message ?? stage.toLowerCase().replace(/_/g, " "),
      url: extra?.url,
    });
  }

  /** Record a failure with a cause classification. */
  failure(e: {
    traceId?: string;
    category: DiagCategory;
    cause: DiagCause;
    message: string;
    technicalReason?: string;
    url?: string;
    stage?: DiagStage;
    severity?: DiagSeverity;
  }): void {
    this.emit({
      traceId: e.traceId,
      requestId: e.traceId,
      category: e.category,
      cause: e.cause,
      severity: e.severity ?? "error",
      message: e.message,
      technicalReason: e.technicalReason,
      url: e.url,
      stage: e.stage,
    });
  }

  
  eventsSince(since: number, clientId?: string): DiagEvent[] {
    const floor = events.length ? events[0].seq : Infinity;
    const merged = kept.filter((x) => x.seq < floor).concat(events);
    return merged
      .filter((x) => x.seq > since && (clientId === undefined || x.clientId === clientId))
      .map(redactDiagEvent);
  }

  /** Snapshot for the zl:getDiag delta poll. */
  snapshot(since: number, clientId?: string): DiagSnapshot {
    return { events: this.eventsSince(since, clientId), lastSeq: diagSeq, demotedInfo };
  }
}


export const ERROR_BODY_CAPTURE_LIMIT = 2048;

export async function captureErrorBodyPrefix(
  stream: ReadableStream<Uint8Array>,
  limit: number = ERROR_BODY_CAPTURE_LIMIT,
): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
      if (total >= limit) {
        void reader.cancel().catch(() => {});
        break;
      }
    }
  } catch {
    /* a partial capture is still a capture */
  }
  const dec = new TextDecoder();
  let text = '';
  for (const c of chunks) text += dec.decode(c, { stream: true });
  text += dec.decode();
  return text.slice(0, limit);
}


export function recordUpstreamStatus(traceId: string, status: number, url?: string): void {
  if (!Number.isInteger(status) || status < 400) return;
  DIAG.emit({
    traceId,
    requestId: traceId,
    category: "UPSTREAM",
    cause: "upstream",
    severity: status >= 500 ? "error" : "warning",
    stage: "UPSTREAM_RESPONSE",
    message: "upstream status " + status + " served to the page (#734)",
    url,
  });
}


export function recordUpstreamEmptyAccepted(traceId: string, url?: string): void {
  DIAG.emit({
    traceId,
    requestId: traceId,
    category: "UPSTREAM",
    cause: "upstream",
    severity: "warning",
    stage: "UPSTREAM_RESPONSE",
    message: "upstream status 202 with an empty body served to the page (#742)",
    url,
  });
}

export const DIAG = new Diag();


export function installWorkerErrorTrap(scope: Pick<EventTarget, "addEventListener" | "removeEventListener">, now: () => number = Date.now): () => void {
  let windowStart = 0;
  let inWindow = 0;
  const record = (kind: string, err: unknown, where?: string): void => {
    const t = now();
    if (t - windowStart > 60_000) {
      windowStart = t;
      inWindow = 0;
    }
    if (++inWindow > 20) return;
    const e = err as { message?: unknown; stack?: unknown } | null | undefined;
    DIAG.emit({
      category: "SERVICE_WORKER",
      cause: "proxy",
      severity: "error",
      message: kind + " in the engine worker",
      technicalReason: (e && typeof e === "object" && e.message !== undefined ? String(e.message) : String(err)) + (where ? " (" + where + ")" : ""),
      stack: e && typeof e === "object" && typeof e.stack === "string" ? e.stack : undefined,
    });
  };
  const onError = (ev: Event): void => {
    const x = ev as ErrorEvent;
    record("uncaught error", x.error ?? x.message, x.filename ? x.filename + ":" + x.lineno : undefined);
  };
  const onRejection = (ev: Event): void => record("unhandled rejection", (ev as PromiseRejectionEvent).reason);
  scope.addEventListener("error", onError);
  scope.addEventListener("unhandledrejection", onRejection);
  return () => {
    scope.removeEventListener("error", onError);
    scope.removeEventListener("unhandledrejection", onRejection);
  };
}


const PAGE_ERROR_BUDGET = 40;
const pageErrors = new Map<string, number>();
export function allowPageError(clientId: string): boolean {
  const n = (pageErrors.get(clientId) ?? 0) + 1;
  pageErrors.set(clientId, n);
  if (pageErrors.size > EVENT_LIMIT) pageErrors.delete(pageErrors.keys().next().value!);
  return n <= PAGE_ERROR_BUDGET;
}
