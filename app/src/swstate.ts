

import { VCTX_CAP, type VirtualContext } from "./vctx";
import { documentCookieRead } from "./cookies";
import {
  engineBindingError,
  fingerprintScript,
  resolveProfile,
  workerFingerprintScript,
  type FingerprintProfile,
} from "./fingerprint";
import { ruleFor, ruleProfile, siteRules } from "./siteconfig";
import { httpsUpgraded } from "./config";
import { currentEngine } from "./transport";
import { loadEmbedderOrigin, saveEmbedderOrigin } from "./embedderstore";

declare const self: ServiceWorkerGlobalScope;


export function withBuildId(base: string, buildId: string | null | undefined): string {
  const b = (buildId ?? "").trim();
  return b ? base + " (build " + b + ")" : base;
}
export const ZEOLITE_BUILD_ID =
  ((import.meta.env.VITE_ZEOLITE_BUILD_ID as string | undefined) || "").trim();
export const ZEOLITE_BASE_VERSION = "3.4.33 Thomsonite";
export const ZEOLITE_VERSION = withBuildId(ZEOLITE_BASE_VERSION, ZEOLITE_BUILD_ID);

/* ---- Per-client virtual contexts (issue #33) ------------------------ */


export const VCTX = new Map<string, VirtualContext>();


export const VCTX_PENDING = new Map<string, Promise<VirtualContext | undefined>>();
const vctxPendingResolvers = new Map<string, (ctx: VirtualContext | undefined) => void>();
export const VCTX_PENDING_BUDGET_MS = 2_000;

export function armVctxPending(clientId: string | undefined): void {
  if (!clientId || VCTX.has(clientId) || VCTX_PENDING.has(clientId)) return;
  if (VCTX_PENDING.size >= VCTX_CAP) {
    const oldest = VCTX_PENDING.keys().next();
    if (!oldest.done && oldest.value !== undefined) {
      VCTX_PENDING.delete(oldest.value);
      vctxPendingResolvers.delete(oldest.value);
    }
  }
  let resolve!: (ctx: VirtualContext | undefined) => void;
  const promise = new Promise<VirtualContext | undefined>((r) => {
    resolve = r;
  });
  VCTX_PENDING.set(clientId, promise);
  vctxPendingResolvers.set(clientId, resolve);
}


export function settleVctxPending(clientId: string | undefined, ctx: VirtualContext | null): void {
  if (!clientId) return;
  const resolve = vctxPendingResolvers.get(clientId);
  if (!resolve) return;
  vctxPendingResolvers.delete(clientId);
  VCTX_PENDING.delete(clientId);
  resolve(ctx ?? undefined);
}


export async function awaitVctxPending(
  clientId: string | undefined,
  budgetMs: number = VCTX_PENDING_BUDGET_MS,
): Promise<void> {
  const pending = clientId ? VCTX_PENDING.get(clientId) : undefined;
  if (!pending) return;
  try {
    await Promise.race([
      pending,
      new Promise<void>((r) => setTimeout(r, budgetMs)),
    ]);
  } catch {
    /* never reject: the caller keeps the ordinary ladder */
  }
}

/** Tests and the kill switch reset. */
export function vctxPendingReset(): void {
  VCTX_PENDING.clear();
  vctxPendingResolvers.clear();
}

/* ---- Degraded flag (finding 5, SW half) ----------------------------- */


let engineDegraded: string | null = null;

export function getEngineDegraded(): string | null {
  return engineDegraded;
}

export function setEngineDegraded(reason: string): void {
  engineDegraded = reason;
}

/* ---- Route-shape toggles (#53, #63) ---------------------------------- */


let routeKeyB64: string | null = null;

let httpsUpgrade = true;

let navHandles = false;

export function getRouteKey(): string | null {
  return routeKeyB64;
}

export function setRouteKey(key: string | null): void {
  routeKeyB64 = key;
}


let embedderOriginState = "";
let embedderRestorePending = true;

let embedderWaiters = new Set<() => void>();
const settleEmbedderWaiters = (): void => {
  const w = embedderWaiters;
  embedderWaiters = new Set();
  for (const resolve of w) resolve();
};


export function embedderRegistered(): Promise<void> {
  if (embedderOriginState !== "") return Promise.resolve();
  return new Promise((resolve) => {
    embedderWaiters.add(resolve);
  });
}

const embedderRestore = loadEmbedderOrigin()
  .then((o) => {
    if (o && !embedderOriginState) {
      embedderOriginState = o;
      settleEmbedderWaiters();
    }
  })
  .catch(() => {
    /* storage unavailable: memory-only, the previous behavior */
  })
  .finally(() => {
    embedderRestorePending = false;
  });
void embedderRestore;


export function embedderRestoreDone(): Promise<void> {
  return embedderRestore;
}

export function getEmbedderOrigin(): string {
  return embedderOriginState;
}


export function embedderGateActive(): boolean {
  return embedderOriginState !== "" || embedderRestorePending;
}

export function setEmbedderOrigin(o: string): void {
  embedderOriginState = o;
  settleEmbedderWaiters();
  void saveEmbedderOrigin(o);
}


let splitConfigSeed: Promise<void> | null = null;
const SPLIT_CONFIG_BUDGET_MS = 3_000;

export const SPLIT_CONFIG_SEED_DEEP_MS = 12_000;
let splitConfigSeedDeepMs = SPLIT_CONFIG_SEED_DEEP_MS;
export function splitConfigSeedDeepForTests(ms: number): void {
  splitConfigSeedDeepMs = ms;
}


export type SplitConfigSeedOutcome = "seeded" | "standalone" | "unknown";
let splitConfigOutcome: SplitConfigSeedOutcome = "unknown";
export function lastSplitConfigSeedOutcome(): SplitConfigSeedOutcome {
  return embedderOriginState !== "" ? "seeded" : splitConfigOutcome;
}


export function ensureSplitConfigSeeded(budgetMs: number = SPLIT_CONFIG_BUDGET_MS): Promise<void> {
  if (embedderOriginState !== "") return Promise.resolve();
  if (splitConfigSeed) return splitConfigSeed;
  splitConfigSeed = (async () => {
    try {
      const fetched = fetch("/build", { cache: "no-store" }).then(
        (r) => r,
        () => null as Response | null,
      );
      const resp = await Promise.race([
        fetched,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), budgetMs)),
      ]);
      if (!resp) {
        
        splitConfigOutcome = "unknown";
        return;
      }
      
      if (resp.status === 404 || resp.status === 405) {
        splitConfigOutcome = "standalone";
        return;
      }
      if (!resp.ok) {
        
        splitConfigOutcome = "unknown";
        return;
      }
      const cfg = (await resp.json()) as { splitShellOrigin?: unknown };
      const o = typeof cfg?.splitShellOrigin === "string" ? cfg.splitShellOrigin : "";
      
      if (!/^https:\/\/[^/]+$/.test(o) || o === self.location.origin) {
        splitConfigOutcome = "standalone";
        return;
      }
      splitConfigOutcome = "seeded";
      setEmbedderOrigin(o);
    } catch {
      
      splitConfigOutcome = "unknown";
    } finally {
      splitConfigSeed = null;
    }
  })();
  return splitConfigSeed;
}


export async function ensureSplitConfigSeededDeep(): Promise<SplitConfigSeedOutcome> {
  await ensureSplitConfigSeeded(SPLIT_CONFIG_BUDGET_MS);
  if (embedderOriginState !== "") return "seeded";
  await ensureSplitConfigSeeded(splitConfigSeedDeepMs);
  return lastSplitConfigSeedOutcome();
}


export function embedderRestorePendingForTests(pending: boolean): void {
  embedderRestorePending = pending;
}

export function isHttpsUpgrade(): boolean {
  return httpsUpgrade;
}

export function setHttpsUpgrade(on: boolean): void {
  httpsUpgrade = on;
}


let spoolUploads = true;

export function spoolUploadsEnabled(): boolean {
  return spoolUploads;
}

export function setSpoolUploads(on: boolean): void {
  spoolUploads = on;
}


let replayCapMb = 32;

export function replayBodyCapBytes(): number {
  return replayCapMb * 1024 * 1024;
}

export function replayCapMbValue(): number {
  return replayCapMb;
}

export function setReplayCapMb(mb: number): void {
  if (!Number.isFinite(mb)) return;
  replayCapMb = Math.min(32, Math.max(1, Math.round(mb)));
}

/* ---- HTTPS-only proceed-anyway (LB #76) ---------------------------- */


const httpExempt = new Set<string>();

function hostOf(dest: string): string | null {
  try {
    return new URL(dest).hostname || null;
  } catch {
    return null;
  }
}

export function httpExemptAdd(dest: string): void {
  const h = hostOf(dest);
  if (h) httpExempt.add(h);
}

export function httpExemptHas(dest: string): boolean {
  const h = hostOf(dest);
  if (!h) return false;
  for (const site of httpExempt) {
    if (h === site || h.endsWith("." + site)) return true;
  }
  return false;
}


export function destUpgraded(dest: string): string {
  const h = hostOf(dest);
  if (h && isLoopbackHost(h)) return dest;
  return httpsUpgraded(dest, isHttpsUpgrade() && !httpExemptHas(dest));
}


function isLoopbackHost(h: string): boolean {
  return (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h) ||
    h === "::1" ||
    h === "[::1]"
  );
}

export function navHandlesEnabled(): boolean {
  return navHandles;
}

export function setNavHandles(on: boolean): void {
  navHandles = on;
}


let queryRoutes = true;

export function queryRoutesEnabled(): boolean {
  return queryRoutes;
}

export function setQueryRoutes(on: boolean): void {
  queryRoutes = on;
}


let coiArmed = false;

export function coiEnabled(): boolean {
  return coiArmed;
}

export function setCoi(on: boolean): void {
  coiArmed = on;
}


let bodyCaptureArmed = false;

export function bodyCaptureEnabled(): boolean {
  return bodyCaptureArmed;
}

export function setBodyCapture(on: boolean): void {
  bodyCaptureArmed = on;
}


let strictOpacity = false;

export function strictOpacityEnabled(): boolean {
  return strictOpacity;
}

export function setStrictOpacity(on: boolean): void {
  strictOpacity = on;
}


let reloadBypass = false;

export function reloadBypassArmed(): boolean {
  return reloadBypass;
}

export function setReloadBypass(on: boolean): void {
  reloadBypass = on;
}


let imageLazy = true;

export function isImageLazy(): boolean {
  return imageLazy;
}

export function setImageLazy(on: boolean): void {
  imageLazy = on;
}


let adaptiveTransit = false;

export function adaptiveTransitEnabled(): boolean {
  return adaptiveTransit;
}

export function setAdaptiveTransit(on: boolean): void {
  adaptiveTransit = on;
}


let locationTargeting = true;

export function locationTargetingEnabled(): boolean {
  return locationTargeting;
}

export function setLocationTargeting(on: boolean): void {
  locationTargeting = on;
}

/* ---- Per-site route table ------------------------------------------ */


const disabledSites = new Set<string>();

export function siteDisabled(target: string): boolean {
  let host: string;
  try {
    host = new URL(target).hostname;
  } catch {
    return false;
  }
  for (const site of disabledSites) {
    if (host === site || host.endsWith("." + site)) return true;
  }
  return false;
}

/** zl:siteRoute: enable or disable interception for one site. */
export function setSiteEnabled(site: string, enabled: boolean): void {
  if (!enabled) disabledSites.add(site);
  else disabledSites.delete(site);
}

/* ---- Download registry ----------------------------------------------- */



/* ---- Fingerprinting resistance (1.8 Telluride) ----------------------- */


let fpProfile: FingerprintProfile | null = null;
let fpScript: string | null = null;

let fpWorkerScript: string | null = null;

export function getFpProfile(): FingerprintProfile | null {
  return fpProfile;
}

export function getFpScript(): string | null {
  return fpScript;
}

export function getFpWorkerScript(): string | null {
  return fpWorkerScript;
}

export function setFingerprint(profile: unknown): { ok: true; profile?: FingerprintProfile } | { ok: false; error: string } {
  if (profile === null || profile === undefined) {
    fpProfile = null;
    fpScript = null;
    fpWorkerScript = null;
    return { ok: true };
  }
  try {
    const p = resolveProfile(profile);
    
    const bindErr = engineBindingError(p, currentEngine());
    if (bindErr) return { ok: false, error: bindErr };
    fpProfile = p;
    fpScript = fingerprintScript(p);
    fpWorkerScript = workerFingerprintScript(p);
    return { ok: true, profile: p };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}


type SiteFp = { p: FingerprintProfile; script: string; workerScript: string } | null;
const siteFpCache = new Map<string, { p: FingerprintProfile; script: string; workerScript: string } | null>();
export async function siteProfileFor(target: string): Promise<SiteFp> {
  let host = "";
  try {
    host = new URL(target).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (siteFpCache.has(host)) return siteFpCache.get(host) ?? null;
  const p = ruleProfile(ruleFor(await siteRules(), target), currentEngine());
  const entry = p ? { p, script: fingerprintScript(p), workerScript: workerFingerprintScript(p) } : null;
  
  if (siteFpCache.size >= 512) siteFpCache.clear();
  siteFpCache.set(host, entry);
  return entry;
}

/* ---- docCookie port registry (#35) ----------------------------------- */


const docCookiePorts = new Map<string, Array<{ port: MessagePort; page: string }>>();
const DOC_COOKIE_PORTS_CAP = 128;


const DOC_COOKIE_PORTS_PER_CLIENT = 16;

export function pushDocCookieView(clientId: string): void {
  const list = clientId ? docCookiePorts.get(clientId) : undefined;
  if (!list) return;
  for (let i = list.length - 1; i >= 0; i--) {
    try {
      list[i].port.postMessage({ ok: true, cookie: documentCookieRead(list[i].page, clientId) });
    } catch {
      
      list.splice(i, 1);
    }
  }
  if (!list.length) docCookiePorts.delete(clientId);
}


export function registerDocCookiePort(clientId: string, port: MessagePort, page: string): void {
  let list = docCookiePorts.get(clientId);
  if (!list) {
    if (docCookiePorts.size >= DOC_COOKIE_PORTS_CAP) {
      const oldest = docCookiePorts.keys().next();
      if (!oldest.done && oldest.value !== undefined) docCookiePorts.delete(oldest.value);
    }
    list = [];
    docCookiePorts.set(clientId, list);
  }
  
  if (list.length >= DOC_COOKIE_PORTS_PER_CLIENT) {
    const evicted = list.shift();
    if (evicted) {
      try {
        evicted.port.close();
      } catch {
        /* already closed */
      }
    }
  }
  list.push({ port, page });
}


const REALM_ORIGIN_CAP = 256;
const realmOrigin = new Map<string, string>();

export function recordRealmOrigin(clientId: string, dest: string): void {
  let origin = "";
  try {
    const u = new URL(dest);
    if (u.protocol === "https:" || u.protocol === "http:") origin = u.origin;
  } catch {
    return;
  }
  if (!clientId || !origin) return;
  realmOrigin.delete(clientId);
  realmOrigin.set(clientId, origin);
  if (realmOrigin.size > REALM_ORIGIN_CAP) {
    const oldest = realmOrigin.keys().next().value;
    if (oldest !== undefined) realmOrigin.delete(oldest);
  }
}


export function realmOriginFor(clientId: string | null | undefined): string | null {
  if (!clientId) return null;
  const v = realmOrigin.get(clientId);
  if (v === undefined) return null;
  realmOrigin.delete(clientId);
  realmOrigin.set(clientId, v);
  return v;
}

/** Tests and the kill switch reset. */
export function realmOriginReset(): void {
  realmOrigin.clear();
}
