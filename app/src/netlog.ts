

import { redactSecrets, traceClient } from "./diag";

/* ---- Network inspector log (Phase 4) -------------------------------- */


export interface NetEntry {
  clientId?: string;
  seq: number;
  ts: number;
  method: string;
  
  path: string;
  /** Real destination URL. */
  dest: string;
  status: number;
  
  ms: number;
  /** Response body size: content-length when present, else -1. */
  bytes: number;
  
  verdict?: string;
  
  rtype: string;
  
  rewritten?: string;
  err?: string;
  /** Diagnostics trace identifier, joinable with zl:getDiag events. */
  traceId?: string;
  
  transport?: "NativeTransit" | "RewriteFallback" | "Blocked" | "browser" | "engine" | "Relay" | "policy";
  /** Machine-readable reason when the decision was RewriteFallback. */
  fallbackReason?: string;
  
  finalDest?: string;
  
  detail?: NetDetail;
}


export interface NetDetail {
  
  internalUrl: string;
  /** Time until response headers, ms. */
  ttfb: number;
  
  foldSource?: string;
  
  initiator?: string;
  
  initiatorType?: string;
  /** Stored raw; redacted at the pull path (#822). */
  reqHeaders?: Record<string, string>;
  
  wireHeaders?: Record<string, string>;
  
  requestBody?: string;
  
  stages?: Record<string, number>;
  /** Stored raw; redacted at the pull path (#822). */
  respHeaders?: Record<string, string>;
  
  cookies?: string[];
  
  crossOrigin?: boolean;
}

export const NET_LIMIT = 256;
export const netLog: NetEntry[] = [];
let netSeq = 0;

const REDACTED_HEADER_NAME = /^(?:cookie|set-cookie|authorization|proxy-authorization)$/i;

function redactHeaderValue(k: string, v: string): string {
  return REDACTED_HEADER_NAME.test(k) ? "[redacted]" : redactSecrets(v);
}

function redactHeaders(v?: Record<string, string>): Record<string, string> | undefined {
  return v && Object.fromEntries(Object.entries(v).map(([k, value]) => [k, redactHeaderValue(k, value)]));
}

/* #822: the ring stores raw entries; every pull path redacts through
   redactNetEntry, so no export shape can carry a secret. */
export function redactNetEntry(e: NetEntry): NetEntry {
  const d = e.detail;
  return {
    ...e,
    path: redactSecrets(e.path),
    dest: redactSecrets(e.dest),
    ...(e.finalDest ? { finalDest: redactSecrets(e.finalDest) } : {}),
    ...(e.err ? { err: redactSecrets(e.err) } : {}),
    ...(e.verdict ? { verdict: redactSecrets(e.verdict) } : {}),
    ...(e.rewritten ? { rewritten: redactSecrets(e.rewritten) } : {}),
    ...(d ? { detail: { ...d,
      internalUrl: redactSecrets(d.internalUrl),
      ...(d.foldSource !== undefined ? { foldSource: redactSecrets(d.foldSource) } : {}),
      ...(d.initiator ? { initiator: redactSecrets(d.initiator) } : {}),
      reqHeaders: redactHeaders(d.reqHeaders),
      respHeaders: redactHeaders(d.respHeaders),
      wireHeaders: redactHeaders(d.wireHeaders),
      ...(d.requestBody !== undefined ? { requestBody: redactSecrets(d.requestBody) } : {}),
      ...(d.cookies !== undefined ? { cookies: d.cookies.map((c) => redactSecrets(c)) } : {}),
    } } : {}),
  };
}

export function netLogPush(entry: Omit<NetEntry, "seq" | "ts">): void {
  netLog.push({ ...entry, clientId: traceClient(entry.traceId), seq: ++netSeq, ts: Date.now() });
  if (netLog.length > NET_LIMIT) netLog.shift();
}


export function netLogAnnotateRewrite(traceId: string, reason: string): void {
  for (let i = netLog.length - 1; i >= 0; i--) {
    if (netLog[i].traceId === traceId) {
      netLog[i].rewritten = reason;
      return;
    }
  }
}


/* #822: stores the raw value; redaction happens at the pull path. */
export function flatRed(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((v, k) => {
    if (k.toLowerCase() === "x-zl-i") return;
    out[k] = v;
  });
  return out;
}


let netGeneration = Date.now();


export function stampNetGeneration(): void {
  netGeneration = Date.now();
}

/** Current generation, for delta-poll replies (zl:getNetLog/zl:getTracing). */
export function netLogGeneration(): number {
  return netGeneration;
}


export function netLogSince(since: number, clientId?: string): NetEntry[] {
  return netLog
    .filter((x) => x.seq > since && (clientId === undefined || x.clientId === clientId))
    .map(redactNetEntry);
}

/** Current ring cursor (zl:recordStart captures it). */
export function netLogCursor(): number {
  return netSeq;
}

