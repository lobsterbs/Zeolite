/* Structured proxy diagnostics: bounded event ring + trace index.
   Phase 1 of the diagnostics foundation. Every significant interception
   step (and every failure) is recorded as a DiagEvent carrying a
   category, severity, lifecycle stage, and cause classification. Events
   share traceIds with the network log entries, so the devtools UI can
   join a request with its full lifecycle. Memory is bounded: 512
   events, 256 trace references. Secrets (authorization headers, cookie
   values, bearer tokens) are redacted before anything is stored.

   #95: the request engine tracks the lifecycle stage a request is in
   and failure events name that stage; classifyStageFailure maps the
   stage to the honest category/cause (a rewrite failure is not an
   upstream failure). A transit decision that leaves the native path is
   an explainable TRANSPORT_FALLBACK stage event; native is the
   default and stays row/counter-only. */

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

/** Why the event happened; "unknown" means instrumentation genuinely
    could not establish a cause. Never guess a more specific cause. */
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

/** Lifecycle stages a resource or navigation can pass through. Not
    every resource uses every stage; only record what actually
    happened. */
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
  /* #787: a same-origin path-changing hop on a GET document
     navigation is answered with one 302 to a fresh handle minted
     for the final destination, so the committed URL matches the
     served document. Informational, never a failure point. */
  | "REDIRECT_REANCHOR"
  | "PINNED_SCRIPT"
  | "ADAPTIVE_RECOVERY"
  /* #456: an over-cap script/worker body serves verbatim (the
     buffering bound); informational, never a failure point. */
  | "RAW_BODY_CAP"
  /* #664: websocket bridge lifecycle stages, emitted by the bridge and
     the relay factory themselves. Bounded to at most one event per
     stage per connection on top of the ring bound; a normal close is
     WS_CLOSE at info severity, never a failure. */
  | "WS_OPEN"
  | "WS_CLOSE"
  | "WS_ERROR"
  /* #685 follow-up: a cf-mitigated challenge document had its inline cZone
     literal relabeled to location.hostname so the orchestrator's
     hostname===cZone gate passes on the opaque /j/ realm. Informational,
     never a failure point. */
  | "CHALLENGE_ZONE_RELABEL"
  /* #694: the verbatim challenge serve spliced the storage-firewall
     prelude (engine-own zl- and zeolite- prefixed names denied in the
     doc realm). Informational, never a failure point. */
  | "CHALLENGE_FIREWALL"
  /* #809: the verbatim challenge serve spliced the display-only zone
     label script after the storage firewall, so the interstitial
     heading names the challenged host again instead of the engine
     host. Informational, never a failure point. */
  | "CHALLENGE_ZONE_LABEL"
  /* #809: repeated verbatim challenge serves for one host inside the
     loop window; the detector emits one CHALLENGE warning row per
     host per window, scoped to the live client. */
  | "CHALLENGE_LOOP"
  /* #724: a siteconfig literal-rewrite "off" rule skipped the JS
     URL-literal pass on this serve (integrity-checked DATA
     literals). Informational, never a failure point. */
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
  /** #454: fixed-vocabulary transport evidence. Never infer these
      from technicalReason/message text. */
  deliveryState?: DiagDeliveryState;
  deliveryTransport?: DiagDeliveryTransport;
  stack?: string;
}

export interface DiagSnapshot {
  events: DiagEvent[];
  lastSeq: number;
}

const EVENT_LIMIT = 512;
const TRACE_LIMIT = 256;

const events: DiagEvent[] = [];
/* Warnings and above are also kept here, so a page's burst of info
   stage events cannot evict the one error that explains a failure
   (a 512-event ring is minutes of noise on a heavy page). */
const KEPT_LIMIT = 256;
const kept: DiagEvent[] = [];
let diagSeq = 0;
/** traceId -> most recent event seq, bounded independently of events. */
const traceIndex = new Map<string, number>();
const traceClients = new Map<string, string>();
export function traceClient(id?: string): string | undefined { return id ? traceClients.get(id) : undefined; }

let traceCounter = 0;

/** #95: map the lifecycle stage a failure broke at to the honest
    category and cause. One table, used by the request engine's catch:
    a failure while rewriting is a rewrite failure, one before the
    engine handed the request upstream is a proxy failure, and
    everything between is upstream. */
export function classifyStageFailure(stage: DiagStage): {
  category: DiagCategory;
  cause: DiagCause;
} {
  if (stage.startsWith("REWRITE") || stage === "RAW_BODY_CAP") return { category: "REWRITE", cause: "rewrite" };
  if (stage === "REQUEST_CREATED" || stage === "REQUEST_INTERCEPTED") return { category: "TRANSPORT", cause: "proxy" };
  return { category: "TRANSPORT", cause: "upstream" };
}

import { activeSeam } from "./seam";

/** Redact secrets from any string before it enters the ring. */
export function redactSecrets(s: string): string {
  const w = activeSeam();
  if (w) {
    try {
      return w.redactSecrets(s);
    } catch {
      /* #633: a trapping seam degrades to the TS chain below; the
         seam contract promises a failed module never regresses. */
    }
  }
  /* shortcut: the userinfo scan below is quadratic on a long scheme-like
     run, and a page can put an 80 KB URL into a diag event (5.6 s).
     Fallback path only (the seam is linear); cut at 4 KiB, the tail is
     dropped rather than kept unredacted. Lift with a linear scanner. */
  if (s.length > 4096) s = s.slice(0, 4096) + "[truncated]";
  return s
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, "$1[redacted]@")
    .replace(/([?&#](?:code|state|nonce|code_verifier|id_token|access_token|refresh_token|session_token|credential|g-recaptcha-response|h-captcha-response|cf-turnstile-response)=)[^&#\s]*/gi, "$1[redacted]")
    // Match the whole authorization value: redacting only the word
    // "Bearer" would leave its actual credential in diagnostic text.
    .replace(/(authorization["'\s:=]+)(?:bearer|basic)\s+\S+/gi, "$1[redacted]")
    // #722: any scheme loses its credential too, not just bearer/basic
    .replace(/(authorization["'\s:=]+)\S+(?:\s+\S+)?/gi, "$1[redacted]")
    // #722: every Cookie pair is redacted, not just the first - the
    // value runs to the end of the line (pairs after a ';' included).
    .replace(/(cookie["'\s:=]+)[^\r\n]*/gi, "$1[redacted]")
    .replace(/((?:bearer|basic)\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[redacted]")
    .replace(/((?:token|password|secret|api[_-]?key)["'\s:=]+)([^&\s;]+)/gi, "$1[redacted]");
}

class Diag {
  /** New trace id, shared with the network log entry. */
  trace(clientId?: string): string {
    traceCounter++;
    const id = "zl-t" + Date.now().toString(36) + "-" + traceCounter.toString(36);
    if (clientId) {
      traceClients.set(id, clientId);
      if (traceClients.size > EVENT_LIMIT) traceClients.delete(traceClients.keys().next().value!);
    }
    return id;
  }

  /** Record one diagnostic event. Secrets are redacted on entry.
      Never throws: a diagnostics failure must not break the request
      that was being observed, and a non-string field (a caught
      non-Error, an undefined message) is coerced, not trusted. */
  emit(e: Omit<DiagEvent, "seq" | "ts">): void {
    try {
      const str = (v: unknown): string => (typeof v === "string" ? v : String(v));
      const opt = (v: unknown): string | undefined => (v === undefined || v === null || v === "" ? undefined : redactSecrets(str(v)));
      const ev: DiagEvent = {
        ...e,
        clientId: traceClient(e.traceId) ?? e.clientId,
        ts: Date.now(),
        seq: ++diagSeq,
        message: redactSecrets(str(e.message)),
        technicalReason: opt(e.technicalReason),
        url: opt(e.url),
        stack: opt(e.stack),
      };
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

  /** Events with seq strictly greater than the cursor. Warnings and
      above that already fell out of the main ring are merged back in,
      in seq order. */
  eventsSince(since: number, clientId?: string): DiagEvent[] {
    const floor = events.length ? events[0].seq : Infinity;
    const merged = kept.filter((x) => x.seq < floor).concat(events);
    return merged.filter((x) => x.seq > since && (clientId === undefined || x.clientId === clientId));
  }

  /** Snapshot for the zl:getDiag delta poll. */
  snapshot(since: number, clientId?: string): DiagSnapshot {
    return { events: this.eventsSince(since, clientId), lastSeq: diagSeq };
  }
}

/* #647: bounded prefix capture of an upstream error body. The caller tees the
   response stream; this drains a bounded prefix of the diagnostic branch so an
   export shows WHY the origin refused (an innertube 400 JSON names the bad
   field) instead of a bare status line. Redacted by the caller like every
   other diagnostic surface. */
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

/** #734: record one upstream response status as a user-facing
    diagnostic. A browser-level resource failure never fires for a
    proxied response (the worker answered the fetch), so without this
    an upstream 4xx/5xx cluster is invisible in the exported ring. 5xx
    is an error, 4xx a warning; below 400 is a no-op. The event ring
    bound (512) keeps a burst from flooding an export. */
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

/** #742: an upstream 202 (Accepted) answered with an empty body is the
    relay-egress wedge signature (deepseek.com/en/ boots white against
    empty CSS/JS). A browser-level resource failure never fires for a
    proxied response (the worker answered the fetch), so without this
    the wedge is invisible in the exported ring. Warning cluster, same
    shape as the #734 ring. */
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

/** Worker-wide failure trap. An uncaught exception or unhandled
    rejection in the engine worker used to vanish (console only, gone
    with the worker). Recorded as a SERVICE_WORKER event with the stack,
    capped per minute so a failing timer cannot flood the ring. Returns
    the detach function. */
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

/* Page-reported errors (bootstrap -> zl:pageError) come from untrusted
   page code, so each document identity gets a small budget; the map is
   bounded like every other per-client table here. */
const PAGE_ERROR_BUDGET = 40;
const pageErrors = new Map<string, number>();
export function allowPageError(clientId: string): boolean {
  const n = (pageErrors.get(clientId) ?? 0) + 1;
  pageErrors.set(clientId, n);
  if (pageErrors.size > EVENT_LIMIT) pageErrors.delete(pageErrors.keys().next().value!);
  return n <= PAGE_ERROR_BUDGET;
}
