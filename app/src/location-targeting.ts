

import { DIAG } from "./diag";
import { experimentalEnabled } from "./experimental-flags";
import { locationPolicy, type LocationPolicy, type SiteRule } from "./siteconfig";
import { locationTargetingEnabled, ZEOLITE_VERSION } from "./swstate";

export interface LocationTargetEvidence {
  origin: string;
  reports: number;
  clientIds: string[];
  locationReads: number;
  markedAt: number | null;
  firstSeen: number;
  lastSeen: number;
}


const MAX_ORIGINS = 512;
const MAX_CLIENTS = 8;
export const LOCATION_TARGET_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const evidence = new Map<string, LocationTargetEvidence>();
let dropped = 0;

function hostOf(target: string): string | null {
  try {
    return new URL(target).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function entry(origin: string): LocationTargetEvidence {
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
    e = { origin, reports: 0, clientIds: [], locationReads: 0, markedAt: null, firstSeen: now, lastSeen: now };
    evidence.set(origin, e);
  }
  e.lastSeen = now;
  return e;
}


export function recordDocumentLocationReads(target: string): void {
  const h = hostOf(target);
  if (!h) return;
  entry(h).locationReads++;
}


export function recordSpa404Report(target: string, clientId: string | undefined): void {
  const h = hostOf(target);
  if (!h) return;
  const e = entry(h);
  e.reports++;
  if (clientId && !e.clientIds.includes(clientId)) {
    if (e.clientIds.length >= MAX_CLIENTS) e.clientIds.shift();
    e.clientIds.push(clientId);
  }
  if (e.markedAt === null && e.clientIds.length >= 2 && e.locationReads > 0) {
    e.markedAt = Date.now();
    DIAG.emit({
      category: "REWRITE",
      severity: "info",
      message: "location auto-targeting marked origin",
      technicalReason: h,
    });
  }
}

function marked(target: string): boolean {
  const h = hostOf(target);
  if (!h) return false;
  const e = evidence.get(h);
  if (!e || e.markedAt === null) return false;
  if (Date.now() - e.lastSeen > LOCATION_TARGET_TTL_MS) {
    evidence.delete(h);
    return false;
  }
  return true;
}


export function resolveLocationPolicy(target: string | null | undefined, rule: SiteRule): LocationPolicy {
  if (rule.locationRewrite) return rule.locationRewrite;
  if (experimentalEnabled("hybridLocation")) {
    return { mode: "hybrid", maxBytes: 4 * 1024 * 1024 };
  }
  if (target && locationTargetingEnabled() && marked(target)) {
    return { mode: "hybrid", maxBytes: 4 * 1024 * 1024 };
  }
  return locationPolicy(rule);
}


export function locationTargetSnapshot(): {
  version: string;
  origins: number;
  dropped: number;
  entries: LocationTargetEvidence[];
} {
  const now = Date.now();
  for (const [k, v] of evidence) {
    if (now - v.lastSeen > LOCATION_TARGET_TTL_MS) evidence.delete(k);
  }
  return { version: ZEOLITE_VERSION, origins: evidence.size, dropped, entries: Array.from(evidence.values()) };
}

/** Tests and the kill switch reset. */
export function locationTargetReset(): void {
  evidence.clear();
  dropped = 0;
}
