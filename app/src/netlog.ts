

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
  /** Redacted request headers. */
  reqHeaders?: Record<string, string>;
  
  wireHeaders?: Record<string, string>;
  
  requestBody?: string;
  
  stages?: Record<string, number>;
  /** Redacted response headers, when a response was produced. */
  respHeaders?: Record<string, string>;
  
  cookies?: string[];
  
  crossOrigin?: boolean;
}

export const NET_LIMIT = 256;
export const netLog: NetEntry[] = [];
let netSeq = 0;

export function netLogPush(entry: Omit<NetEntry, "seq" | "ts">): void {
  const headers = (v?: Record<string, string>) => v && Object.fromEntries(Object.entries(v).map(([k, value]) => [k, /^(?:cookie|set-cookie|authorization|proxy-authorization)$/i.test(k) ? "[redacted]" : redactSecrets(value)]));
  const d = entry.detail;
  netLog.push({ ...entry,
    path: redactSecrets(entry.path), dest: redactSecrets(entry.dest),
    ...(entry.finalDest ? { finalDest: redactSecrets(entry.finalDest) } : {}),
    ...(entry.err ? { err: redactSecrets(entry.err) } : {}),
    ...(entry.verdict ? { verdict: redactSecrets(entry.verdict) } : {}),
    ...(d ? { detail: { ...d, internalUrl: redactSecrets(d.internalUrl),
      ...(d.initiator ? { initiator: redactSecrets(d.initiator) } : {}),
      reqHeaders: headers(d.reqHeaders), respHeaders: headers(d.respHeaders),
      wireHeaders: headers(d.wireHeaders),
      ...(d.requestBody !== undefined ? { requestBody: redactSecrets(d.requestBody) } : {}),
    } } : {}),
    clientId: traceClient(entry.traceId), seq: ++netSeq, ts: Date.now(),
  });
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


export function flatRed(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((v, k) => {
    const name = k.toLowerCase();
    if (name === "x-zl-i") return;
    if (name === "cookie" || name === "authorization" || name === "proxy-authorization" || name === "set-cookie") {
      out[k] = "[redacted]";
      return;
    }
    out[k] = redactSecrets(v);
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
  return netLog.filter((x) => x.seq > since && (clientId === undefined || x.clientId === clientId));
}

/** Current ring cursor (zl:recordStart captures it). */
export function netLogCursor(): number {
  return netSeq;
}

