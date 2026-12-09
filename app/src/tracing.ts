import { redactSecrets } from "./diag";

export interface TraceEntry {
  seq: number;
  ts: number;

  subsystem: string;
  rule?: string;
  original: string;
  result: string;
  resource?: string;
  traceId?: string;
}

const LIMIT = 512;
const ring: TraceEntry[] = [];
let seq = 0;
let enabled = false;

export function tracingEnabled(): boolean {
  return enabled;
}

export function setTracing(on: boolean): void {
  enabled = on;
}

export function traceDecision(d: Omit<TraceEntry, "seq" | "ts">, shadow = false): void {
  if (!enabled && !shadow) return;

  if (shadow) {
    if (d.subsystem !== "transport" || d.rule !== "adaptive-shadow" ||
        !/^(NativeTransit|RewriteFallback|Blocked)$/.test(d.original) ||
        !/^(native|light|full|required|blocked):(default|request-destination|response-content-type|manual-policy|challenge-namespace)$/.test(d.result)) return;
    d = { subsystem: "transport", rule: "adaptive-shadow",
      original: d.original, result: d.result,
      traceId: typeof d.traceId === "string" && /^zl-t[a-z0-9]+-[a-z0-9]+$/.test(d.traceId)
        ? d.traceId : undefined };
  }
  ring.push({ ...d, seq: ++seq, ts: Date.now() });
  if (ring.length > LIMIT) ring.shift();
}

export function redactTraceEntry(e: TraceEntry): TraceEntry {
  return {
    ...e,
    ...(e.rule !== undefined ? { rule: redactSecrets(e.rule) } : {}),
    original: redactSecrets(e.original),
    result: redactSecrets(e.result),
  };
}

export function tracingSnapshot(since: number): {
  entries: TraceEntry[];
  lastSeq: number;
  enabled: boolean;
} {
  return { entries: ring.filter((x) => x.seq > since).map(redactTraceEntry), lastSeq: seq, enabled };
}

export function tracingResetForTests(): void {
  ring.length = 0;
  seq = 0;
  enabled = false;
}
