

import { ZEOLITE_VERSION } from "./swstate";

export interface AdaptiveOriginEvidence {
  origin: string;
  observed: number;
  provenUnchanged: number;
  literalChanged: number;
  specifierChanged: number;
  bodyPassFailures: number;
  failureTraces: string[];
  demotionsServed: number;
  
  upstream3xx: number;
  upstream4xx: number;
  upstream5xx: number;
  challengePages: number;
  transportErrors: number;
  rewriteStageErrors: number;
  firstSeen: number;
  lastSeen: number;
}


export type ServeFailureClass =
  | "UPSTREAM_3XX"
  | "UPSTREAM_4XX"
  | "UPSTREAM_5XX"
  | "CHALLENGE_PAGE"
  | "TRANSPORT_ERROR"
  | "REWRITE_STAGE_ERROR";


export function classifyServeFailure(
  status: number | null,
  failure: "transport" | "rewrite" | null,
  challenge: boolean,
): ServeFailureClass | null {
  if (challenge) return "CHALLENGE_PAGE";
  if (failure === "rewrite") return "REWRITE_STAGE_ERROR";
  if (failure === "transport") return "TRANSPORT_ERROR";
  if (status === null || status < 300) return null;
  if (status < 400) return "UPSTREAM_3XX";
  if (status < 500) return "UPSTREAM_4XX";
  return "UPSTREAM_5XX";
}


const MAX_ORIGINS = 512;
const MAX_TRACES = 8;
const CORROBORATE_FAILURES = 3;
const CORROBORATE_TRACES = 2;
export const ADAPTIVE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const evidence = new Map<string, AdaptiveOriginEvidence>();
let dropped = 0;


let stampedVersion: string | null = null;
let versionResets = 0;
let versionSource: () => string = () => ZEOLITE_VERSION;


export function adaptiveEvidenceVersionForTests(v: string | null): void {
  versionSource = v === null ? () => ZEOLITE_VERSION : () => v;
}

function versionGate(): void {
  const v = versionSource();
  if (stampedVersion === v) return;
  if (stampedVersion !== null) {
    evidence.clear();
    dropped = 0;
    versionResets++;
  }
  stampedVersion = v;
}

function hostOf(target: string): string | null {
  try {
    return new URL(target).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function entry(origin: string): AdaptiveOriginEvidence {
  versionGate();
  let e = evidence.get(origin);
  const now = Date.now();
  if (!e) {
    if (evidence.size >= MAX_ORIGINS) {
      const oldest = evidence.keys().next().value;
      if (oldest !== undefined) {
        evidence.delete(oldest);
        dropped++;
      }
    }
    e = {
      origin,
      observed: 0,
      provenUnchanged: 0,
      literalChanged: 0,
      specifierChanged: 0,
      bodyPassFailures: 0,
      failureTraces: [],
      demotionsServed: 0,
      upstream3xx: 0,
      upstream4xx: 0,
      upstream5xx: 0,
      challengePages: 0,
      transportErrors: 0,
      rewriteStageErrors: 0,
      firstSeen: now,
      lastSeen: now,
    };
    evidence.set(origin, e);
  }
  e.lastSeen = now;
  return e;
}


export function recordJsServeOutcome(
  target: string,
  o: { specifierChanged: boolean; literalChanged: boolean; literalSkipped: boolean },
): void {
  const h = hostOf(target);
  if (!h) return;
  const e = entry(h);
  e.observed++;
  if (o.specifierChanged) e.specifierChanged++;
  if (o.literalChanged) e.literalChanged++;
  if (!o.specifierChanged && !o.literalChanged && !o.literalSkipped) e.provenUnchanged++;
}


export function recordBodyPassFailure(target: string, traceId: string): void {
  const h = hostOf(target);
  if (!h) return;
  const e = entry(h);
  e.bodyPassFailures++;
  if (!e.failureTraces.includes(traceId)) {
    if (e.failureTraces.length >= MAX_TRACES) e.failureTraces.shift();
    e.failureTraces.push(traceId);
  }
}


export function recordServeFailure(target: string, cls: ServeFailureClass | null): void {
  if (!cls) return;
  const h = hostOf(target);
  if (!h) return;
  const e = entry(h);
  if (cls === "UPSTREAM_3XX") e.upstream3xx++;
  else if (cls === "UPSTREAM_4XX") e.upstream4xx++;
  else if (cls === "UPSTREAM_5XX") e.upstream5xx++;
  else if (cls === "CHALLENGE_PAGE") e.challengePages++;
  else if (cls === "TRANSPORT_ERROR") e.transportErrors++;
  else e.rewriteStageErrors++;
}


export function literalPassDemotion(target: string): boolean {
  versionGate();
  const h = hostOf(target);
  if (!h) return false;
  const e = evidence.get(h);
  if (!e) return false;
  if (Date.now() - e.lastSeen > ADAPTIVE_TTL_MS) {
    evidence.delete(h);
    return false;
  }
  return e.bodyPassFailures >= CORROBORATE_FAILURES && e.failureTraces.length >= CORROBORATE_TRACES;
}


export function noteDemotionServed(target: string): void {
  const h = hostOf(target);
  if (!h) return;
  entry(h).demotionsServed++;
}


export const NATIVE_CANDIDATE_MIN_SERVES = 20;
function isNativeCandidate(e: AdaptiveOriginEvidence): boolean {
  return e.observed >= NATIVE_CANDIDATE_MIN_SERVES && e.provenUnchanged === e.observed && e.bodyPassFailures === 0;
}


export function adaptiveEvidenceSnapshot(): {
  version: string;
  origins: number;
  dropped: number;
  versionResets: number;
  entries: Array<AdaptiveOriginEvidence & { nativeCandidate: boolean }>;
} {
  versionGate();
  const now = Date.now();
  for (const [k, v] of evidence) {
    if (now - v.lastSeen > ADAPTIVE_TTL_MS) evidence.delete(k);
  }
  return { version: versionSource(), origins: evidence.size, dropped, versionResets, entries: Array.from(evidence.values(), (e) => ({ ...e, nativeCandidate: isNativeCandidate(e) })) };
}


export function adaptiveEvidenceReset(): void {
  evidence.clear();
  dropped = 0;
  versionResets = 0;
  stampedVersion = null;
}
