import { redactSecrets, traceClient } from "./diag";

export interface NetEntry {
  clientId?: string;
  seq: number;
  ts: number;
  method: string;

  path: string;
  dest: string;
  status: number;

  ms: number;
  bytes: number;

  verdict?: string;

  rtype: string;

  rewritten?: string;
  err?: string;
  traceId?: string;

  transport?: "NativeTransit" | "RewriteFallback" | "Blocked" | "browser" | "engine" | "Relay" | "policy";
  fallbackReason?: string;

  finalDest?: string;

  detail?: NetDetail;
}

export interface NetDetail {

  internalUrl: string;
  ttfb: number;

  foldSource?: string;

  initiator?: string;

  initiatorType?: string;
  reqHeaders?: Record<string, string>;

  wireHeaders?: Record<string, string>;

  requestBody?: string;

  respBody?: string;

  stages?: Record<string, number>;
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

export const NETLOG_RAW_WAIT_MS = 5000;
export const NETLOG_RAW_ACK = "I understand that nothing in the netlog is sanitized";
export const NETLOG_RESP_BODY_CAP = 65536;

let rawArmAt = 0;
let rawMode = false;

export function netlogRawEnabled(): boolean {
  return rawMode;
}

export function armNetlogRaw(): void {
  rawArmAt = Date.now();
}

export function netlogRawStatus(): { armed: boolean; armedAt: number; waitMs: number; remainingMs: number } {
  const remainingMs = rawMode || rawArmAt === 0 ? 0 : Math.max(0, NETLOG_RAW_WAIT_MS - (Date.now() - rawArmAt));
  return { armed: rawMode, armedAt: rawArmAt, waitMs: NETLOG_RAW_WAIT_MS, remainingMs };
}

export function enableNetlogRaw(ack: string): { ok: boolean; error?: string } {
  if (rawMode) return { ok: true };
  if (ack !== NETLOG_RAW_ACK) return { ok: false, error: "acknowledgement phrase mismatch" };
  if (rawArmAt === 0 || Date.now() - rawArmAt < NETLOG_RAW_WAIT_MS)
    return { ok: false, error: "forced wait has not elapsed since arming" };
  rawMode = true;
  return { ok: true };
}

export function disableNetlogRaw(): void {
  rawMode = false;
  rawArmAt = 0;
}

export function resetNetlogRawForTests(): void {
  rawMode = false;
  rawArmAt = 0;
}

function redactNetEntry(e: NetEntry): NetEntry {
  if (rawMode) return e;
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
      ...(d.respBody !== undefined ? { respBody: redactSecrets(d.respBody) } : {}),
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

export function netLogAnnotateRespBody(traceId: string, body: string): void {
  for (let i = netLog.length - 1; i >= 0; i--) {
    if (netLog[i].traceId === traceId) {
      const e = netLog[i];
      if (!e.detail) e.detail = { internalUrl: e.path, ttfb: 0 };
      e.detail.respBody = body;
      return;
    }
  }
}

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

export function netLogGeneration(): number {
  return netGeneration;
}

export function netLogSince(since: number, clientId?: string): NetEntry[] {
  return netLog
    .filter((x) => x.seq > since && (clientId === undefined || x.clientId === clientId))
    .map(redactNetEntry);
}

export function netLogCursor(): number {
  return netSeq;
}
