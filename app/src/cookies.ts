

import { decodeNavHandleRoot, encodeDest } from "./codec";
import { DIAG } from "./diag";
import { traceDecision } from "./tracing";
import { openDb, idbGet, idbPut, STORE_COOKIES } from "./extensions/idb";

import { getDomain, getPublicSuffix } from "tldts";
import { initCookiesWasmGlue, type CookiesWasmCore } from "./cookieswasm";

export type SameSite = "strict" | "lax" | "none";


export type SameSitePolicy = "off" | "approx";

/* Session import merge rules for jarMerge (2.2 Arsenide). */
export type JarConflictRule = "import-wins" | "keep-existing" | "keep-newest";

/** Initiator context for cookie attachment (SameSite approximation). */
export interface CookieRequestContext {
  
  initiator?: string;
  
  navigation?: boolean;
  
  clientId?: string;
}

let sameSitePolicy: SameSitePolicy = "off";


export function setSameSitePolicy(p: unknown): SameSitePolicy {
  sameSitePolicy = p === "approx" ? "approx" : "off";
  return sameSitePolicy;
}

export function sameSitePolicyState(): SameSitePolicy {
  return sameSitePolicy;
}

export interface Cookie {
  name: string;
  value: string;
  /** Cookie Domain as stored (leading dot stripped, lowercase). */
  domain: string;
  
  hostOnly: boolean;
  /** RFC 6265 default-path applied at admission. */
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite: SameSite | null;
  /** Expiry in epoch ms; 0 = session cookie. */
  expires: number;
  /** Admission time; RFC 6265 ordering tie-break. */
  created: number;
}

export interface VirtualOrigin {
  origin: string;
  /** Collision-free canonical-origin id, independent of page storage tokens. */
  id: string;
  /** Zeolite-internal representation: engine path base of the origin. */
  pathBase: string;
}


export interface SetCookieResult {
  name: string;
  stored: boolean;
  deleted: boolean;
  rejected?: string;
  cookie?: Cookie;
  replaced?: boolean;
  namespace?: string;
}



const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

const COOKIE_OCTET_RE = /^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*$/;

export function isValidCookieName(s: string): boolean {
  return COOKIE_NAME_RE.test(s);
}

export function isValidCookieValue(s: string): boolean {
  return COOKIE_OCTET_RE.test(s);
}


function isValidFacadePath(p: string): boolean {
  return !/[\x00-\x1F\x7F;]/.test(p);
}



export interface JarCookieChange {
  result: SetCookieResult;
  responseUrl: string;
  fromScript: boolean;
}

const jarChangeListeners = new Set<(c: JarCookieChange) => void>();

export function onCookieJarChange(l: (c: JarCookieChange) => void): () => void {
  jarChangeListeners.add(l);
  return () => jarChangeListeners.delete(l);
}

function noteJarChange(result: SetCookieResult, responseUrl: string, fromScript: boolean): void {
  if (!result.cookie) return;
  for (const l of [...jarChangeListeners]) {
    try {
      l({ result, responseUrl, fromScript });
    } catch {
      /* a listener must never break the admission path */
    }
  }
}

/* ---- virtual-origin registry --------------------------------------- */

const registry = new Map<string, VirtualOrigin>();


const originById = new Map<string, string>();




function originJarId(origin: string): string {
  return "o" + Array.from(new TextEncoder().encode(new URL(origin).origin), b => b.toString(16).padStart(2, "0")).join("");
}

export function registerOrigin(origin: string): VirtualOrigin {
  origin = new URL(origin).origin;
  let e = registry.get(origin);
  if (!e) {
    e = { origin, id: originJarId(origin), pathBase: encodeDest(origin) };
    registry.set(origin, e);
    originById.set(e.id, origin);
  }
  return e;
}

/* ---- jar ------------------------------------------------------------- */


const jars = new Map<string, Cookie[]>();



let wasmCore: CookiesWasmCore | null = null;


const jarChains = new Map<string, Promise<unknown>>();
const JAR_CHAIN_GLOBAL = "\u0000jar";


function onJarChain<T>(key: string, fn: () => T): T {
  const prev = jarChains.get(key) ?? Promise.resolve();
  let out!: T;
  let err: unknown;
  let threw = false;
  try {
    out = fn();
  } catch (e) {
    threw = true;
    err = e;
  }
  jarChains.set(key, prev.then(() => undefined, () => undefined).then(() => {
    if (threw) throw err;
  }));
  if (threw) throw err;
  return out;
}


export function withJarChain<T>(key: string, fn: () => T): Promise<T> {
  const prev = jarChains.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  jarChains.set(key, run.then(() => undefined, () => undefined));
  return run;
}


async function withWholeJar<T>(fn: () => T): Promise<T> {
  await Promise.all([...jarChains.values()].map((p) => p.catch(() => undefined)));
  return withJarChain(JAR_CHAIN_GLOBAL, fn);
}


interface WasmOutcome {
  name: string;
  stored: boolean;
  deleted: boolean;
  rejected?: string;
  cookie?: Cookie | null;
  replaced?: boolean;
  evicted?: Cookie[];
}


function jarsByNamespace(): Map<string, Array<[string, Cookie[]]>> {
  const groups = new Map<string, Array<[string, Cookie[]]>>();
  for (const [key, list] of jars) {
    const sep = key.indexOf(SEP);
    const ns = sep < 0 ? PROFILE_DEFAULT : key.slice(0, sep);
    const id = sep < 0 ? key : key.slice(sep + 1);
    let g = groups.get(ns);
    if (!g) groups.set(ns, (g = []));
    g.push([id, list]);
  }
  return groups;
}


function migrateJarsIntoWasm(core: CookiesWasmCore): void {
  for (const [ns, entries] of jarsByNamespace()) core.replaceNs(ns, JSON.stringify(entries));
  jars.clear();
}


export async function initCookiesWasm(): Promise<void> {
  const core = await initCookiesWasmGlue();
  core.setPsl((d: string) => {
    try {
      return isPublicSuffix(d);
    } catch {
      return true;
    }
  });
  
  await withWholeJar(() => {
    migrateJarsIntoWasm(core);
    wasmCore = core;
  });
}



const PROFILE_DEFAULT = "default";

export function isDefaultJarNamespace(ns: string | undefined): boolean {
  return ns === PROFILE_DEFAULT;
}

const PROFILE_UNBOUND = "\u0000unbound";
const SEP = "\u0000";
let profile = PROFILE_DEFAULT;


const clientRoots = new Map<string, string>();
const rootProfiles = new Map<string, string>();
const unboundClients = new Set<string>();

function rootOf(clientId?: string): string | null {
  if (!clientId) return null;
  return clientRoots.get(clientId) ?? (rootProfiles.has(clientId) ? clientId : null);
}

function activeProfile(clientId?: string): string {
  const root = rootOf(clientId);
  if (root) {
    
    return rootProfiles.get(root) ?? (profileRestoreFailed || anySessionProfileActive() ? PROFILE_UNBOUND : PROFILE_DEFAULT);
  }
  if (clientId && unboundClients.has(clientId)) return PROFILE_UNBOUND;
  if (profileRestoreFailed && !globalProfileAssigned) return PROFILE_UNBOUND;
  return profile;
}

function namespaceForProfile(pid: string, root: string | null): string {
  if (pid === PROFILE_DEFAULT) return PROFILE_DEFAULT;
  return root ? `client:${encodeURIComponent(root)}:${encodeURIComponent(pid)}` : `legacy:${encodeURIComponent(pid)}`;
}

function namespaceForClient(clientId?: string): string {
  return namespaceForProfile(activeProfile(clientId), rootOf(clientId));
}


const UNBOUND_GLOBAL_NAMESPACE = namespaceForProfile(PROFILE_UNBOUND, null);


export function anySessionProfileActive(): boolean {
  if (profile !== PROFILE_DEFAULT) return true;
  for (const pid of rootProfiles.values()) if (pid !== PROFILE_DEFAULT) return true;
  return false;
}


const PROFILE_CACHE = "zeolite-jar-profile-v1";
let jarProfilesPromise: Promise<void> | null = null;
let profilePersistChain: Promise<void> = Promise.resolve();
let profileRestoreFailed = false;
let globalProfileAssigned = false;
const assignedRoots = new Set<string>();

function validProfileName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 64 && !value.includes(SEP);
}

export function jarProfilesReady(): Promise<void> {
  if (!jarProfilesPromise) {
    jarProfilesPromise = (async () => {
      if (typeof caches === "undefined") throw new Error("profile storage unavailable");
      const c = await caches.open(PROFILE_CACHE);
      const r = await c.match("profiles");
      if (!r) return;
      const j = (await r.json()) as { v?: unknown; profile?: unknown; roots?: unknown; uncertain?: unknown };
      if (!j || (j.v !== undefined && j.v !== 1) || (j.uncertain !== undefined && typeof j.uncertain !== "boolean") || !validProfileName(j.profile) || !j.roots || typeof j.roots !== "object" || Array.isArray(j.roots)) {
        throw new Error("invalid profile snapshot");
      }
      const roots = Object.entries(j.roots);
      if (roots.some(([root, pid]) => !root || !validProfileName(pid))) throw new Error("invalid root profile");
      if (j.uncertain === true) profileRestoreFailed = true;
      
      if (!globalProfileAssigned) profile = j.profile;
      for (const [root, pid] of roots) {
        if (!assignedRoots.has(root)) rootProfiles.set(root, pid as string);
      }
    })().catch(() => {
      // The unreadable snapshot may describe an incognito session.
      // Only explicitly assigned roots (or a legacy global assignment)
      
      profileRestoreFailed = true;
    });
  }
  return jarProfilesPromise;
}

function persistJarProfiles(): void {
  profilePersistChain = profilePersistChain.then(async () => {
    // Restore untouched roots before writing, otherwise a host pushing
    
    await jarProfilesReady();
    if (typeof caches === "undefined") return;
    const snapshot = { v: 1, profile, roots: Object.fromEntries(rootProfiles), uncertain: profileRestoreFailed };
    const c = await caches.open(PROFILE_CACHE);
    await c.put("profiles", new Response(JSON.stringify(snapshot)));
  }).catch(() => {
    
  });
}

function profileNameForNamespace(namespace: string): string {
  if (namespace === PROFILE_DEFAULT) return PROFILE_DEFAULT;
  const clientNamespace = namespace.startsWith("client:");
  const rest = clientNamespace ? namespace.slice("client:".length) : namespace;
  const value = clientNamespace
    ? rest.slice(rest.lastIndexOf(":") + 1)
    : rest.startsWith("legacy:")
      ? rest.slice("legacy:".length)
      : rest;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Internal jar-map key for the selected namespace. */
function jarKey(originId: string, namespace = PROFILE_DEFAULT): string {
  return namespace === PROFILE_DEFAULT ? originId : namespace + SEP + originId;
}


function inProfile(key: string, namespace = PROFILE_DEFAULT): boolean {
  return namespace === PROFILE_DEFAULT ? !key.includes(SEP) : key.startsWith(namespace + SEP);
}

function clearNamespace(namespace: string): void {
  if (wasmCore) {
    wasmCore.clearNs(namespace);
    return;
  }
  for (const key of [...jars.keys()]) if (key.startsWith(namespace + SEP)) jars.delete(key);
}


const navHandleRoots = new Map<string, { root: string; expires: number }>();

function navHandleToken(routeUrl: string | undefined): string | null {
  if (!routeUrl) return null;
  try {
    const path = routeUrl.startsWith("/") ? routeUrl.split(/[?#]/, 1)[0] : new URL(routeUrl).pathname;
    return /^\/__zl_navh__\/([^/]+)/.exec(path)?.[1] ?? null;
  } catch {
    return null;
  }
}

export function registerJarNavHandle(routeUrl: string, clientId?: string): void {
  const root = rootOf(clientId) ?? clientId ?? null;
  const token = navHandleToken(routeUrl);
  if (!root || !rootProfiles.has(root) || !token) return;
  const now = Date.now();
  for (const [key, value] of navHandleRoots) if (value.expires <= now) navHandleRoots.delete(key);
  navHandleRoots.set(token, { root, expires: now + 120_000 });
  while (navHandleRoots.size > 256) {
    const oldest = navHandleRoots.keys().next().value;
    if (oldest === undefined) break;
    navHandleRoots.delete(oldest);
  }
}

export function inheritJarClient(
  sourceId: string | undefined,
  resultingId: string | undefined,
  routeUrl?: string,
): string | undefined {
  const token = navHandleToken(routeUrl);
  const pending = token ? navHandleRoots.get(token) : undefined;
  if (token && pending) navHandleRoots.delete(token);
  const root = rootOf(sourceId) ?? (
    pending && pending.expires > Date.now() && rootProfiles.has(pending.root) ? pending.root : null
  ) ?? (token ? decodeNavHandleRoot(token) : null);
  if (sourceId && root) {
    clientRoots.set(sourceId, root);
    unboundClients.delete(sourceId);
  }
  if (resultingId) {
    if (root) {
      clientRoots.set(resultingId, root);
      unboundClients.delete(resultingId);
    } else {
      clientRoots.delete(resultingId);
      unboundClients.delete(resultingId);
    }
  }
  return root ?? sourceId;
}


export function markJarClientUnbound(clientId?: string): void {
  if (clientId && !rootOf(clientId) && anySessionProfileActive()) unboundClients.add(clientId);
}

export function pruneJarClients(activeClientIds: ReadonlySet<string>): void {
  const liveRoots = new Set<string>();
  let prunedProfiles = false;
  for (const [id, root] of clientRoots) if (activeClientIds.has(id)) liveRoots.add(root);
  for (const [root, pid] of rootProfiles) {
    if (!activeClientIds.has(root) && !liveRoots.has(root)) {
      assignedRoots.add(root);
      rootProfiles.delete(root);
      prunedProfiles = true;
      if (pid !== PROFILE_DEFAULT) clearNamespace(namespaceForProfile(pid, root));
    }
  }
  for (const [id, root] of clientRoots) {
    if (!activeClientIds.has(id)) {
      clientRoots.delete(id);
    } else if (!rootProfiles.has(root) && anySessionProfileActive()) {
      
      clientRoots.delete(id);
      unboundClients.add(id);
    }
  }
  for (const id of unboundClients) if (!activeClientIds.has(id)) unboundClients.delete(id);
  for (const [token, entry] of navHandleRoots) {
    if (entry.expires <= Date.now() || !rootProfiles.has(entry.root)) navHandleRoots.delete(token);
  }
  
  if (prunedProfiles) persistJarProfiles();
}


export function setJarProfile(p: unknown, clientId?: string): { ok: boolean; profile: string } {
  const next =
    typeof p === "string" && p.length > 0 && p.length <= 64 && !p.includes(SEP)
      ? p
      : PROFILE_DEFAULT;
  if (clientId) {
    const root = rootOf(clientId) ?? clientId;
    const prev = rootProfiles.get(root) ?? PROFILE_DEFAULT;
    assignedRoots.add(root);
    rootProfiles.set(root, next);
    clientRoots.set(clientId, root);
    if (prev !== PROFILE_DEFAULT && prev !== next) {
      clearNamespace(namespaceForProfile(prev, root));
    }
    persistJarProfiles();
    return { ok: true, profile: next };
  }
  globalProfileAssigned = true;
  const prev = profile;
  if (prev !== PROFILE_DEFAULT && prev !== next) {
    clearNamespace(namespaceForProfile(prev, null));
  }
  profile = next;
  persistJarProfiles();
  return { ok: true, profile };
}


export function jarProfileState(clientId?: string): string {
  return activeProfile(clientId);
}


export function jarClientHasRoot(clientId?: string): boolean {
  return !!rootOf(clientId);
}

interface ParsedUrl {
  origin: string;
  host: string;
  path: string;
  secure: boolean;
}

function parseUrl(u: string): ParsedUrl | null {
  try {
    const p = new URL(u);
    if (p.protocol !== "https:" && p.protocol !== "http:") return null;
    return {
      origin: p.origin,
      host: p.hostname.toLowerCase(),
      path: p.pathname || "/",
      secure: p.protocol === "https:",
    };
  } catch {
    return null;
  }
}


function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host.endsWith(".localhost") || /^127\.\d+\.\d+\.\d+$/.test(host) || host === "[::1]";
}


function isSecureOrigin(u: ParsedUrl): boolean {
  return u.secure || isLoopbackHost(u.host);
}


function looksLikeIp(host: string): boolean {
  return /^\d+\.\d+\.\d+\.\d+$/.test(host);
}

function domainMatch(host: string, domain: string): boolean {
  return host === domain || (host.endsWith("." + domain) && !looksLikeIp(host));
}


function isPublicSuffix(domain: string): boolean {
  if (!domain.includes(".")) return false;
  return getPublicSuffix(domain, { allowPrivateDomains: true }) === domain;
}


function siteOfHost(host: string): string {
  if (looksLikeIp(host) || !host.includes(".")) return host;
  return getDomain(host, { allowPrivateDomains: true }) ?? host;
}


function sameSiteAllows(c: Cookie, u: ParsedUrl, ctx?: CookieRequestContext): boolean {
  if (sameSitePolicy !== "approx") return true;
  const effective = c.sameSite ?? "lax";
  if (effective === "none") return true;
  const init = ctx?.initiator ? parseUrl(ctx.initiator) : null;
  if (!init) return true; /* unknown initiator: honest approximation */
  const siteKey = (x: ParsedUrl): string => (x.secure ? "https" : "http") + " " + siteOfHost(x.host);
  if (siteKey(u) === siteKey(init)) return true;
  return effective === "lax" && ctx?.navigation === true;
}

/** RFC 6265 5.1.4 default-path. */
function defaultPath(uriPath: string): string {
  if (!uriPath.startsWith("/")) return "/";
  const last = uriPath.lastIndexOf("/");
  return last <= 0 ? "/" : uriPath.slice(0, last);
}

function pathMatch(reqPath: string, cookiePath: string): boolean {
  if (cookiePath === "/" || reqPath === cookiePath) return true;
  return reqPath.startsWith(cookiePath) && (cookiePath.endsWith("/") || reqPath[cookiePath.length] === "/");
}


const COOKIE_MONTHS: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

export function parseCookieDate(s: string): number | null {
  let hour = -1, minute = -1, second = -1;
  let day = -1, month = -1, year = -1;
  let foundTime = false, foundDay = false, foundMonth = false, foundYear = false;
  let overflowDay = 0;
  for (const tok of s.split(/[\x09\x20-\x2F\x3B-\x40\x5B-\x60\x7B-\x7E]+/)) {
    if (!tok) continue;
    if (!foundTime) {
      const m = /^(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?/.exec(tok);
      if (m) {
        hour = Number(m[1]);
        minute = Number(m[2]);
        second = m[3] === undefined ? 0 : Number(m[3]);
        foundTime = true;
        continue;
      }
    }
    if (!foundDay) {
      const m = /^(\d{1,2})(?!\d)/.exec(tok);
      if (m) {
        const d = Number(m[1]);
        if (d >= 1 && d <= 31) { day = d; foundDay = true; continue; }
        if (!overflowDay && d >= 60 && d <= 99) { overflowDay = d; continue; }
      }
    }
    if (!foundMonth) {
      const mm = /^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i.exec(tok);
      if (mm) { month = COOKIE_MONTHS[mm[1].toLowerCase()]; foundMonth = true; continue; }
    }
    if (!foundYear) {
      const m = /^(\d{2,4})(?!\d)/.exec(tok);
      if (m) {
        let y = Number(m[1]);
        
        if (y <= 99) y = y >= 70 ? 1900 + y : 2000 + y;
        year = y; foundYear = true; continue;
      }
    }
  }
  if (overflowDay && day === -1) {
    
    day = overflowDay - 1;
    if (day >= 1 && day <= 31) foundDay = true;
  }
  if (!foundTime || !foundDay || !foundMonth || !foundYear) return null;
  if (year < 1601 || hour > 23 || minute > 59 || second > 59) return null;
  return Date.UTC(year, month, day, hour, minute, second);
}




export const COOKIE_MAX_BYTES = 4096;

export const COOKIE_MAX_PER_DOMAIN = 180;

export const COOKIE_MAX_TOTAL = 3300;

const COOKIE_AGE_LIMIT_SECONDS = 34560000;

function cookieByteSize(name: string, value: string): number {
  const enc = new TextEncoder();
  return enc.encode(name).length + enc.encode(value).length;
}


function sweepJarLimits(namespace: string, protect?: (c: Cookie) => boolean): Cookie[] {
  const now = Date.now();
  const live = (c: Cookie): boolean => c.expires === 0 || c.expires > now;
  const order = (a: Cookie, b: Cookie): number => {
    const ea = a.expires === 0 ? Number.MAX_SAFE_INTEGER : a.expires;
    const eb = b.expires === 0 ? Number.MAX_SAFE_INTEGER : b.expires;
    return ea - eb || a.created - b.created;
  };
  const removed: Cookie[] = [];
  const dropFrom = (bucket: string, doomed: Cookie[]): void => {
    if (!doomed.length) return;
    const dead = new Set(doomed);
    const keep = (jars.get(bucket) ?? []).filter((c) => !dead.has(c));
    if (keep.length) jars.set(bucket, keep);
    else jars.delete(bucket);
  };
  
  for (const [k, list] of jars) {
    if (!inProfile(k, namespace)) continue;
    const dead = list.filter((c) => !live(c));
    if (dead.length) {
      dropFrom(k, dead);
      removed.push(...dead);
    }
  }
  
  const collect = (): Map<string, Array<{ k: string; c: Cookie }>> => {
    const byDomain = new Map<string, Array<{ k: string; c: Cookie }>>();
    for (const [k, list] of jars) {
      if (!inProfile(k, namespace)) continue;
      for (const c of list) {
        if (!live(c)) continue;
        let arr = byDomain.get(c.domain);
        if (!arr) byDomain.set(c.domain, (arr = []));
        arr.push({ k, c });
      }
    }
    return byDomain;
  };
  const evict = (entries: Array<{ k: string; c: Cookie }>, excess: number): void => {
    const candidates = entries.filter((e) => !protect || !protect(e.c));
    candidates.sort((x, y) => order(x.c, y.c));
    const perBucket = new Map<string, Cookie[]>();
    for (const e of candidates.slice(0, excess)) {
      let arr = perBucket.get(e.k);
      if (!arr) perBucket.set(e.k, (arr = []));
      arr.push(e.c);
      removed.push(e.c);
    }
    for (const [k, doomed] of perBucket) dropFrom(k, doomed);
  };
  
  for (const entries of collect().values()) {
    if (entries.length > COOKIE_MAX_PER_DOMAIN) evict(entries, entries.length - COOKIE_MAX_PER_DOMAIN);
  }
  
  const all = [...collect().values()].flat();
  if (all.length > COOKIE_MAX_TOTAL) evict(all, all.length - COOKIE_MAX_TOTAL);
  return removed;
}


function noteEvictions(removed: Cookie[], namespace: string): void {
  if (!removed.length) return;
  for (const c of removed) {
    noteJarChange(
      { name: c.name, stored: false, deleted: true, cookie: c, replaced: true, namespace },
      "",
      false,
    );
  }
  DIAG.emit({
    category: "COOKIE",
    cause: "browser_limit",
    severity: "info",
    message: "jar limit enforcement removed " + removed.length + " cookie(s)",
  });
}



function emitWasmRejection(reason: string, name: string, responseUrl: string): void {
  switch (reason) {
    case "malformed":
      DIAG.emit({ category: "COOKIE", cause: "blocked", severity: "warning", message: "set-cookie rejected: malformed" });
      return;
    case "control character":
      DIAG.emit({ category: "COOKIE", cause: "blocked", severity: "warning", message: "set-cookie rejected: control character in name or value" });
      return;
    case "samesite none without secure":
      DIAG.emit({ category: "COOKIE", cause: "blocked", severity: "warning", message: "set-cookie rejected: samesite none without secure" });
      return;
    case "secure from insecure origin":
      DIAG.emit({ category: "COOKIE", cause: "blocked", severity: "warning", message: "set-cookie rejected: secure cookie from insecure origin" });
      return;
    case "domain":
      DIAG.emit({
        category: "COOKIE",
        cause: "blocked",
        severity: "warning",
        message: "set-cookie rejected: domain does not scope response host",
        url: responseUrl,
      });
      traceDecision({ subsystem: "cookies", original: responseUrl, result: "rejected:domain " + name });
      return;
    case "prefix requires secure":
      DIAG.emit({ category: "COOKIE", cause: "blocked", severity: "warning", message: "set-cookie rejected: __Secure- or __Host- prefix without secure" });
      return;
    case "__Host- requires host-only and path /":
      DIAG.emit({ category: "COOKIE", cause: "blocked", severity: "warning", message: "set-cookie rejected: __Host- prefix needs host-only and path /" });
      return;
    case "size":
      DIAG.emit({ category: "COOKIE", cause: "blocked", severity: "warning", message: "set-cookie rejected: name+value exceed the 4096-byte limit" });
      traceDecision({ subsystem: "cookies", original: responseUrl, result: "rejected:size " + name });
      return;
    case "httponly":
      DIAG.emit({ category: "COOKIE", cause: "blocked", severity: "warning", message: "document.cookie write refused: HttpOnly cookie" });
      return;
    case "secure shadow":
      DIAG.emit({ category: "COOKIE", cause: "blocked", severity: "warning", message: "set-cookie refused: a non-secure write would shadow a secure cookie" });
      return;
  }
}


function wasmOutcomeToResult(o: WasmOutcome, namespace: string, responseUrl: string, fromScript: boolean): SetCookieResult {
  if (o.stored && o.cookie) {
    noteEvictions(o.evicted ?? [], namespace);
    schedulePersist();
    traceDecision({ subsystem: "cookies", original: responseUrl, result: "stored " + o.cookie.name });
    const result: SetCookieResult = { name: o.name, stored: true, deleted: false, cookie: o.cookie, replaced: !!o.replaced, namespace };
    noteJarChange(result, responseUrl, fromScript);
    return result;
  }
  if (o.deleted) {
    schedulePersist();
    traceDecision({ subsystem: "cookies", original: responseUrl, result: "deleted " + o.name });
    const result: SetCookieResult = { name: o.name, stored: false, deleted: true, cookie: o.cookie ?? undefined, replaced: true, namespace };
    noteJarChange(result, responseUrl, fromScript);
    return result;
  }
  if (o.rejected) {
    emitWasmRejection(o.rejected, o.name, responseUrl);
    return { name: o.name, stored: false, deleted: false, rejected: o.rejected };
  }
  return { name: o.name, stored: false, deleted: false };
}


function admitCookie(
  responseUrl: string,
  header: string,
  fromScript = false,
  namespace = PROFILE_DEFAULT,
): SetCookieResult {
  const core = wasmCore;
  if (core) {
    const u = parseUrl(responseUrl);
    if (u) {
      const bucket = registerOrigin(u.origin).id;
      const batch = core.storeBatch(namespace, bucket, responseUrl, JSON.stringify([header]), fromScript, Date.now());
      let outcomes: WasmOutcome[] | null = null;
      try {
        const parsed = JSON.parse(batch) as unknown;
        if (Array.isArray(parsed) && parsed.length === 1) outcomes = parsed as WasmOutcome[];
      } catch {
        /* fall through to the TS body */
      }
      if (outcomes) return wasmOutcomeToResult(outcomes[0], namespace, responseUrl, fromScript);
    }
  }
  return admitCookieTs(responseUrl, header, fromScript, namespace);
}

/* The TS admission body, verbatim: the fail-safe fallback. */
function admitCookieTs(
  responseUrl: string,
  header: string,
  fromScript = false,
  namespace = PROFILE_DEFAULT,
): SetCookieResult {
  const u = parseUrl(responseUrl);
  const semi = header.indexOf(";");
  const pair = (semi < 0 ? header : header.slice(0, semi)).trim();
  const eq = pair.indexOf("=");
  const name = eq > 0 ? pair.slice(0, eq).trim() : "";
  if (!name || !u) {
    DIAG.emit({ category: "COOKIE", cause: "blocked", severity: "warning", message: "set-cookie rejected: malformed" });
    return { name: "", stored: false, deleted: false, rejected: "malformed" };
  }
  const value = eq > 0 ? pair.slice(eq + 1).trim() : "";
  
  if (/[\x00-\x1F\x7F]/.test(name) || /[\x00-\x1F\x7F]/.test(value)) {
    DIAG.emit({ category: "COOKIE", cause: "blocked", severity: "warning", message: "set-cookie rejected: control character in name or value" });
    return { name: "", stored: false, deleted: false, rejected: "control character" };
  }

  let domain = "";
  let hostOnly = true;
  let path = "";
  let secure = false;
  let httpOnly = false;
  let sameSite: SameSite | null = null;
  let expires = 0;
  let hasExpires = false;
  let maxAge: number | null = null;

  const rest = semi < 0 ? "" : header.slice(semi + 1);
  for (const part of rest.split(";")) {
    const p = part.trim();
    if (!p) continue;
    const i = p.indexOf("=");
    const key = (i < 0 ? p : p.slice(0, i)).trim().toLowerCase();
    const val = i < 0 ? "" : p.slice(i + 1).trim();
    switch (key) {
      case "domain": {
        
        if (val !== "" && !/[\x00-\x1F\x7F]/.test(val)) {
          
          const stripped = val.startsWith(".") ? val.slice(1) : val;
          if (stripped !== "") {
            domain = stripped.toLowerCase();
            hostOnly = false;
          }
        }
        break;
      }
      case "path": {
        if (val.startsWith("/") && !/[\x00-\x1F\x7F]/.test(val)) path = val;
        break;
      }
      case "secure":
        secure = true;
        break;
      case "httponly":
        httpOnly = true;
        break;
      case "samesite": {
        const sv = val.toLowerCase();
        sameSite = sv === "strict" ? "strict" : sv === "lax" ? "lax" : sv === "none" ? "none" : null;
        break;
      }
      case "max-age": {
        if (/^-?\d+$/.test(val)) maxAge = Number(val);
        break;
      }
      case "expires": {
        
        const t = parseCookieDate(val);
        if (t !== null && !Number.isNaN(t)) {
          expires = t;
          hasExpires = true;
        }
        break;
      }
    }
  }

  /* Spec rule: SameSite=None requires Secure. */
  if (sameSite === "none" && !secure) {
    DIAG.emit({ category: "COOKIE", cause: "blocked", severity: "warning", message: "set-cookie rejected: samesite none without secure" });
    return { name, stored: false, deleted: false, rejected: "samesite none without secure" };
  }

  
  if (secure && !isSecureOrigin(u)) {
    DIAG.emit({ category: "COOKIE", cause: "blocked", severity: "warning", message: "set-cookie rejected: secure cookie from insecure origin" });
    return { name, stored: false, deleted: false, rejected: "secure from insecure origin" };
  }

  if (!domain) domain = u.host;
  const pathAttr = path;
  path = path || defaultPath(u.path);

  
  const refuseDomain = (): SetCookieResult => {
    DIAG.emit({
      category: "COOKIE",
      cause: "blocked",
      severity: "warning",
      message: "set-cookie rejected: domain does not scope response host",
      url: responseUrl,
    });
    traceDecision({ subsystem: "cookies", original: responseUrl, result: "rejected:domain " + name });
    return { name, stored: false, deleted: false, rejected: "domain" };
  };
  if (!hostOnly) {
    if (isPublicSuffix(domain)) {
      if (domain !== u.host) return refuseDomain();
      hostOnly = true;
      domain = u.host;
    } else if (!domainMatch(u.host, domain) || (!domain.includes(".") && domain !== u.host)) {
      return refuseDomain();
    }
  }

  
  const lname = name.toLowerCase();
  if ((lname.startsWith("__secure-") || lname.startsWith("__host-")) && !secure) {
    DIAG.emit({ category: "COOKIE", cause: "blocked", severity: "warning", message: "set-cookie rejected: __Secure- or __Host- prefix without secure" });
    return { name, stored: false, deleted: false, rejected: "prefix requires secure" };
  }
  if (lname.startsWith("__host-") && (!hostOnly || pathAttr !== "/")) {
    DIAG.emit({ category: "COOKIE", cause: "blocked", severity: "warning", message: "set-cookie rejected: __Host- prefix needs host-only and path /" });
    return { name, stored: false, deleted: false, rejected: "__Host- requires host-only and path /" };
  }

  
  if (!secure && !isSecureOrigin(u)) {
    let shadowed = false;
    for (const [key, list] of jars) {
      if (!inProfile(key, namespace)) continue;
      for (const c of list) {
        if (
          c.secure &&
          c.name === name &&
          (domainMatch(c.domain, domain) || domainMatch(domain, c.domain)) &&
          pathMatch(path, c.path)
        ) {
          shadowed = true;
          break;
        }
      }
      if (shadowed) break;
    }
    if (shadowed) {
      DIAG.emit({ category: "COOKIE", cause: "blocked", severity: "warning", message: "set-cookie refused: a non-secure write would shadow a secure cookie" });
      return { name, stored: false, deleted: false, rejected: "secure shadow" };
    }
  }

  const now = Date.now();
  
  const isDeletion = maxAge !== null ? maxAge <= 0 : hasExpires && expires <= now;
  
  const expiry =
    maxAge !== null
      ? now + Math.min(maxAge, COOKIE_AGE_LIMIT_SECONDS) * 1000
      : expires > now + COOKIE_AGE_LIMIT_SECONDS * 1000
        ? now + COOKIE_AGE_LIMIT_SECONDS * 1000
        : expires;

  
  if (!isDeletion && cookieByteSize(name, value) > COOKIE_MAX_BYTES) {
    DIAG.emit({ category: "COOKIE", cause: "blocked", severity: "warning", message: "set-cookie rejected: name+value exceed the 4096-byte limit" });
    traceDecision({ subsystem: "cookies", original: responseUrl, result: "rejected:size " + name });
    return { name, stored: false, deleted: false, rejected: "size" };
  }

  const key = jarKey(registerOrigin(u.origin).id, namespace);
  const sameCookie = (c: Cookie) => c.name === name && c.domain === domain && c.hostOnly === hostOnly && c.path === path;

  if (isDeletion) {
    
    let removedCookie: Cookie | null = null;
    let removedAny = false;
    for (const [k, list] of jars) {
      if (!inProfile(k, namespace)) continue;
      const kept = list.filter((c) => {
        if (sameCookie(c) && !(fromScript && c.httpOnly)) {
          if (removedCookie === null || c.created < removedCookie.created) removedCookie = c;
          removedAny = true;
          return false;
        }
        return true;
      });
      if (kept.length !== list.length) {
        if (kept.length) jars.set(k, kept);
        else jars.delete(k);
      }
    }
    if (removedAny) {
      schedulePersist();
      traceDecision({ subsystem: "cookies", original: responseUrl, result: "deleted " + name });
      const result: SetCookieResult = {
        name,
        stored: false,
        deleted: true,
        cookie: removedCookie ?? undefined,
        replaced: true,
        namespace,
      };
      noteJarChange(result, responseUrl, fromScript);
      return result;
    }
    return { name, stored: false, deleted: false };
  }

  
  let targetKey: string | null = null;
  let targetIdx = -1;
  let existing: Cookie | null = null;
  for (const [k, list] of jars) {
    if (!inProfile(k, namespace)) continue;
    for (let i = 0; i < list.length; i++) {
      if (!sameCookie(list[i])) continue;
      if (existing === null || list[i].created < existing.created) {
        targetKey = k;
        targetIdx = i;
        existing = list[i];
      }
    }
  }
  
  if (fromScript && existing && existing.httpOnly) {
    DIAG.emit({ category: "COOKIE", cause: "blocked", severity: "warning", message: "document.cookie write refused: HttpOnly cookie" });
    return { name, stored: false, deleted: false, rejected: "httponly" };
  }
  const fresh: Cookie = {
    name,
    value,
    domain,
    hostOnly,
    path,
    secure,
    httpOnly,
    sameSite,
    expires: expiry,
    created: existing ? existing.created : now,
  };
  if (existing && targetKey !== null) {
    
    for (const [k, list] of jars) {
      if (!inProfile(k, namespace) || k === targetKey) continue;
      const kept = list.filter((c) => !sameCookie(c));
      if (kept.length !== list.length) {
        if (kept.length) jars.set(k, kept);
        else jars.delete(k);
      }
    }
    const jar = jars.get(targetKey)!;
    jar[targetIdx] = fresh;
    jars.set(targetKey, jar);
  } else {
    const jar = jars.get(key) ?? [];
    jar.push(fresh);
    jars.set(key, jar);
  }
  
  noteEvictions(sweepJarLimits(namespace, (c) => c === fresh), namespace);
  schedulePersist();
  traceDecision({ subsystem: "cookies", original: responseUrl, result: "stored " + name });
  const result: SetCookieResult = { name, stored: true, deleted: false, cookie: fresh, replaced: existing !== null, namespace };
  noteJarChange(result, responseUrl, fromScript);
  return result;
}


export function jarHeaders(resp: Response): Headers {
  const raw = (resp as Response & { rawHeaders?: Array<[string, string]> }).rawHeaders;
  if (!Array.isArray(raw)) return resp.headers;
  const h = new Headers();
  
  const setCookies: string[] = [];
  for (const [k, v] of raw) {
    if (k.toLowerCase() === "set-cookie") setCookies.push(v);
    h.append(k, v);
  }
  if (setCookies.length) (h as Headers & { rawSetCookies?: string[] }).rawSetCookies = setCookies;
  return h;
}


export function applySetCookie(responseUrl: string, headers: Headers, clientId?: string): SetCookieResult[] {
  
  const rawSetCookies = (headers as Headers & { rawSetCookies?: string[] }).rawSetCookies;
  const getSetCookie = (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  const raw = rawSetCookies ?? (typeof getSetCookie === "function" ? getSetCookie.call(headers) : []);
  const list = raw.length > 0 ? raw : headers.has("set-cookie") ? [headers.get("set-cookie")!] : [];
  
  if (namespaceForClient(clientId) === UNBOUND_GLOBAL_NAMESPACE) return [];
  
  const originKey = (() => {
    try {
      return new URL(responseUrl).origin;
    } catch {
      return responseUrl;
    }
  })();
  return onJarChain(originKey, () => list.map((h) => admitCookie(responseUrl, h, false, namespaceForClient(clientId))));
}


export function cookieHeaderFor(requestUrl: string, ctx?: CookieRequestContext): string | null {
  const u = parseUrl(requestUrl);
  if (!u) return null;
  if (wasmCore) {
    
    const namespace = namespaceForClient(ctx?.clientId);
    if (namespace === UNBOUND_GLOBAL_NAMESPACE) return null;
    const r = JSON.parse(wasmCore.matchRequest(namespace, requestUrl, Date.now())) as { matched: Cookie[]; purged: Cookie[] };
    if (r.purged.length) schedulePersist();
    const matched = r.matched.filter((c) => sameSiteAllows(c, u, ctx));
    return matched.length ? matched.map((c) => c.name + "=" + c.value).join("; ") : null;
  }
  const now = Date.now();
  let purged = false;
  for (const [key, list] of jars) {
    const keep = list.filter((c) => c.expires === 0 || c.expires > now);
    if (keep.length !== list.length) {
      purged = true;
      if (keep.length) jars.set(key, keep);
      else jars.delete(key);
    }
  }
  if (purged) schedulePersist();
  
  const namespace = namespaceForClient(ctx?.clientId);
  if (namespace === UNBOUND_GLOBAL_NAMESPACE) return null;
  const matched: Cookie[] = [];
  for (const [key, list] of jars) {
    if (!inProfile(key, namespace)) continue;
    for (const c of list) {
      const domainOk = c.hostOnly ? u.host === c.domain : domainMatch(u.host, c.domain);
      
      if (domainOk && (!c.secure || u.secure) && pathMatch(u.path, c.path) && sameSiteAllows(c, u, ctx)) {
        matched.push(c);
      }
    }
  }
  matched.sort((a, b) => b.path.length - a.path.length || a.created - b.created);
  return matched.length ? matched.map((c) => c.name + "=" + c.value).join("; ") : null;
}


export function documentCookieRead(pageUrl: string, clientId?: string): string {
  
  return matchDocumentCookies(pageUrl, clientId).map((c) => c.name + "=" + c.value).join("; ");
}


function matchDocumentCookies(pageUrl: string, clientId?: string): Cookie[] {
  const u = parseUrl(pageUrl);
  if (!u) return [];
  const now = Date.now();
  const namespace = namespaceForClient(clientId);
  
  if (namespace === UNBOUND_GLOBAL_NAMESPACE) return [];
  if (wasmCore) {
    return JSON.parse(wasmCore.matchDocument(namespace, pageUrl, Date.now())) as Cookie[];
  }
  const matched: Cookie[] = [];
  for (const [key, list] of jars) {
    if (!inProfile(key, namespace)) continue;
    for (const c of list) {
      if (c.httpOnly || (c.expires !== 0 && c.expires <= now)) continue;
      const domainOk = c.hostOnly ? u.host === c.domain : domainMatch(u.host, c.domain);
      
      if (domainOk && (!c.secure || u.secure) && pathMatch(u.path, c.path)) matched.push(c);
    }
  }
  matched.sort((a, b) => b.path.length - a.path.length || a.created - b.created);
  return matched;
}


export interface FacadeCookie {
  name: string;
  value: string;
  /** Real document path scope (the #144 path-visible relaxation). */
  path: string;
  secure: boolean;
  sameSite: SameSite | null;
  /** Expiry epoch ms, 0 for a session cookie. */
  expires: number;
}


export function documentCookieItems(pageUrl: string, clientId?: string): FacadeCookie[] {
  return matchDocumentCookies(pageUrl, clientId).map((c) => ({
    name: c.name,
    value: c.value,
    path: c.path,
    secure: c.secure,
    sameSite: c.sameSite,
    expires: c.expires,
  }));
}


export function cookieStoreOp(
  op: string | undefined,
  init: Record<string, unknown> | undefined,
  pageUrl: string,
  clientId?: string,
): { items: FacadeCookie[]; view: string } {
  if (init) {
    
    if (op === "set") {
      const name = String(init.name ?? "");
      const value = String(init.value ?? "");
      if (!isValidCookieName(name)) throw new TypeError("cookieStore.set: invalid cookie name");
      if (!isValidCookieValue(value)) throw new TypeError("cookieStore.set: invalid cookie value");
      if (typeof init.path === "string" && init.path.startsWith("/") && !isValidFacadePath(init.path)) {
        throw new TypeError("cookieStore.set: invalid cookie path");
      }
      const parts: string[] = [name + "=" + value];
      if (typeof init.path === "string" && init.path.startsWith("/")) parts.push("Path=" + init.path);
      if (typeof init.expires === "number" && init.expires > 0) parts.push("Expires=" + new Date(init.expires).toUTCString());
      const ss = init.sameSite;
      if (ss === "strict" || ss === "lax" || ss === "none") parts.push("SameSite=" + ss);
      if (init.secure === true) parts.push("Secure");
      documentCookieWrite(pageUrl, parts.join("; "), clientId);
    } else if (op === "delete") {
      const name = String(init.name ?? "");
      if (!isValidCookieName(name)) throw new TypeError("cookieStore.delete: invalid cookie name");
      if (typeof init.path === "string" && init.path.startsWith("/") && !isValidFacadePath(init.path)) {
        throw new TypeError("cookieStore.delete: invalid cookie path");
      }
      const parts: string[] = [name + "="];
      if (typeof init.path === "string" && init.path.startsWith("/")) parts.push("Path=" + init.path);
      parts.push("Max-Age=0");
      documentCookieWrite(pageUrl, parts.join("; "), clientId);
    }
  }
  return { items: documentCookieItems(pageUrl, clientId), view: documentCookieRead(pageUrl, clientId) };
}


let engineHostForTests: string | null = null;

function engineServingHost(): string {
  if (engineHostForTests !== null) return engineHostForTests;
  try {
    return String(self.location.hostname).toLowerCase();
  } catch {
    return "";
  }
}

function normalizeEngineScopedDomain(pageUrl: string, cookie: string): string {
  const m = /;\s*domain=([^\s;]+)/i.exec(cookie);
  if (!m) return cookie;
  const d = m[1].toLowerCase().replace(/^\./, "");
  const page = parseUrl(pageUrl);
  const pageHost = page ? page.host.toLowerCase() : "";
  
  if (pageHost && (pageHost === d || pageHost.endsWith("." + d))) return cookie;
  const host = engineServingHost();
  if (!host || (host !== d && !host.endsWith("." + d))) return cookie;
  DIAG.emit({
    category: "COOKIE",
    cause: "proxy",
    severity: "info",
    message: "document.cookie Domain=" + d + " scopes the engine host; stored host-only on the page origin (#812)",
  });
  return cookie.replace(/;\s*domain=[^\s;]+/i, "");
}


export function documentCookieWrite(pageUrl: string, cookie: string, clientId?: string): SetCookieResult {
  
  if (namespaceForClient(clientId) === UNBOUND_GLOBAL_NAMESPACE) {
    const pair = cookie.replace(/;\s*httponly\b/gi, "").split(";")[0].trim();
    const eq = pair.indexOf("=");
    return { name: eq > 0 ? pair.slice(0, eq).trim() : pair, stored: false, deleted: false, rejected: "unbound-client" };
  }
  const pageOriginKey = (() => {
    try {
      return new URL(pageUrl).origin;
    } catch {
      return pageUrl;
    }
  })();
  return onJarChain(pageOriginKey, () => admitCookie(pageUrl, normalizeEngineScopedDomain(pageUrl, cookie).replace(/;\s*httponly\b/gi, ""), true, namespaceForClient(clientId)));
}


export function jarRemoveIdentities(
  ids: Array<{ name: string; domain: string; hostOnly: boolean; path: string }>,
  clientId?: string,
): number {
  if (wasmCore) {
    const removed = wasmCore.removeIdentities(
      clientId ? namespaceForClient(clientId) : PROFILE_DEFAULT,
      JSON.stringify(ids),
    );
    if (removed > 0) {
      schedulePersist();
      for (const i of ids) {
        traceDecision({ subsystem: "cookies", original: "browser.cookies.remove", result: "api-removed " + i.name });
      }
    }
    return removed;
  }
  const sameIdentity = (c: Cookie) =>
    ids.some(
      (i) => i.name === c.name && i.domain === c.domain && i.hostOnly === c.hostOnly && i.path === c.path,
    );
  let removed = 0;
  const namespace = clientId ? namespaceForClient(clientId) : PROFILE_DEFAULT;
  for (const [key, list] of jars) {
    if (!inProfile(key, namespace)) continue;
    const keep = list.filter((c) => !sameIdentity(c));
    if (keep.length === list.length) continue;
    removed += list.length - keep.length;
    if (keep.length) jars.set(key, keep);
    else jars.delete(key);
  }
  if (removed > 0) {
    schedulePersist();
    for (const i of ids) {
      traceDecision({ subsystem: "cookies", original: "browser.cookies.remove", result: "api-removed " + i.name });
    }
  }
  return removed;
}


export function jarSnapshot(clientId?: string): Map<string, Cookie[]> {
  const out = new Map<string, Cookie[]>();
  const namespace = namespaceForClient(clientId);
  if (wasmCore) {
    const entries = JSON.parse(wasmCore.exportNs(namespace)) as Array<[string, Cookie[]]>;
    for (const [id, list] of entries) out.set(id, list.map((c) => ({ ...c })));
    return out;
  }
  for (const [k, v] of jars) {
    if (!inProfile(k, namespace)) continue;
    const id = k.includes(SEP) ? k.slice(k.indexOf(SEP) + 1) : k;
    out.set(id, v.map((c) => ({ ...c })));
  }
  return out;
}




function originIdOf(origin: unknown): string | null {
  if (typeof origin !== "string" || origin.length === 0) return null;
  const u = parseUrl(origin);
  if (u) return registerOrigin(u.origin).id;
  return /^[a-z0-9]+$/.test(origin) ? origin : null;
}

export interface JarOriginView {
  
  origin: string | null;
  /** Stable internal id (the jar key namespace). */
  id: string;
  cookies: Cookie[];
}

export interface JarProfileView {
  profile: string;
  active: boolean;
  cookies: number;
  origins: JarOriginView[];
}


export function jarEnumeration(clientId?: string): JarProfileView[] {
  const byProfile = new Map<string, Map<string, Cookie[]>>();
  const activeNamespace = namespaceForClient(clientId);
  if (wasmCore) {
    const all: Array<[string, Array<[string, Cookie[]]>]> = clientId
      ? [[activeNamespace, JSON.parse(wasmCore.exportNs(activeNamespace)) as Array<[string, Cookie[]]>]]
      : Object.entries(JSON.parse(wasmCore.exportAll()) as Record<string, Array<[string, Cookie[]]>>);
    for (const [ns, entries] of all) {
      const pid = profileNameForNamespace(ns);
      let m = byProfile.get(pid);
      if (!m) {
        m = new Map<string, Cookie[]>();
        byProfile.set(pid, m);
      }
      for (const [id, list] of entries) m.set(id, list);
    }
  } else {
    for (const [k, list] of jars) {
      const sep = k.indexOf(SEP);
      const namespace = sep < 0 ? PROFILE_DEFAULT : k.slice(0, sep);
      if (clientId && namespace !== activeNamespace) continue;
      const pid = profileNameForNamespace(namespace);
      const id = sep < 0 ? k : k.slice(sep + 1);
      let m = byProfile.get(pid);
      if (!m) {
        m = new Map<string, Cookie[]>();
        byProfile.set(pid, m);
      }
      m.set(id, list);
    }
  }
  const active = activeProfile(clientId);
  if (!byProfile.has(active)) byProfile.set(active, new Map<string, Cookie[]>());
  const out: JarProfileView[] = [];
  for (const [pid, m] of byProfile) {
    const origins: JarOriginView[] = [];
    let count = 0;
    for (const [id, list] of m) {
      count += list.length;
      origins.push({ origin: originById.get(id) ?? null, id, cookies: list.map((c) => ({ ...c })) });
    }
    origins.sort((a, b) => (a.origin ?? a.id).localeCompare(b.origin ?? b.id));
    out.push({ profile: pid, active: pid === active, cookies: count, origins });
  }
  return out;
}


export function jarDefaultEnumeration(): JarProfileView[] {
  if (wasmCore) {
    const views: JarOriginView[] = [];
    let count = 0;
    const entries = JSON.parse(wasmCore.exportNs(PROFILE_DEFAULT)) as Array<[string, Cookie[]]>;
    for (const [id, list] of entries) {
      count += list.length;
      views.push({ origin: originById.get(id) ?? null, id, cookies: list.map((c) => ({ ...c })) });
    }
    views.sort((a, b) => (a.origin ?? a.id).localeCompare(b.origin ?? b.id));
    return [{ profile: PROFILE_DEFAULT, active: true, cookies: count, origins: views }];
  }
  const origins = new Map<string, Cookie[]>();
  for (const [key, list] of jars) {
    if (!inProfile(key, PROFILE_DEFAULT)) continue;
    origins.set(key, list);
  }
  const views: JarOriginView[] = [];
  let count = 0;
  for (const [id, list] of origins) {
    count += list.length;
    views.push({ origin: originById.get(id) ?? null, id, cookies: list.map((c) => ({ ...c })) });
  }
  views.sort((a, b) => (a.origin ?? a.id).localeCompare(b.origin ?? b.id));
  return [{ profile: PROFILE_DEFAULT, active: true, cookies: count, origins: views }];
}


export function jarClearScope(
  profileId: unknown,
  origin: unknown,
  clientId?: string,
): { ok: boolean; error?: string; jars: number; cookies: number } {
  let pid: string;
  if (profileId === undefined || profileId === null) {
    pid = activeProfile(clientId);
  } else if (
    typeof profileId === "string" &&
    profileId.length > 0 &&
    profileId.length <= 64 &&
    !profileId.includes(SEP)
  ) {
    pid = profileId;
  } else {
    return { ok: false, error: "invalid profile", jars: 0, cookies: 0 };
  }
  let id: string | null;
  if (origin === undefined) {
    id = null;
  } else {
    id = originIdOf(origin);
    if (id === null) return { ok: false, error: "invalid origin", jars: 0, cookies: 0 };
  }
  if (wasmCore) {
    const namespace = namespaceForProfile(pid, rootOf(clientId));
    let jarsCleared = 0;
    let cookiesCleared = 0;
    if (id === null) {
      const cleared = JSON.parse(wasmCore.clearNs(namespace)) as { jars: number; cookies: number };
      jarsCleared = cleared.jars;
      cookiesCleared = cleared.cookies;
    } else {
      
      const host = parseUrl(String(origin))?.host ?? null;
      if (host !== null) {
        const cleared = JSON.parse(wasmCore.clearScoped(namespace, host)) as {
          jars: number;
          cookies: number;
        };
        jarsCleared = cleared.jars;
        cookiesCleared = cleared.cookies;
      } else {
        cookiesCleared = wasmCore.clearBucket(namespace, id);
        jarsCleared = cookiesCleared > 0 ? 1 : 0;
      }
    }
    if (jarsCleared > 0 && pid === PROFILE_DEFAULT) schedulePersist();
    return { ok: true, jars: jarsCleared, cookies: cookiesCleared };
  }
  let jarsCleared = 0;
  let cookiesCleared = 0;
  const namespace = namespaceForProfile(pid, rootOf(clientId));
  if (id === null) {
    const scoped = (k: string) => inProfile(k, namespace);
    for (const k of [...jars.keys()]) {
      if (!scoped(k)) continue;
      const list = jars.get(k);
      cookiesCleared += list ? list.length : 0;
      jars.delete(k);
      jarsCleared++;
    }
  } else {
    const host = parseUrl(String(origin))?.host ?? null;
    if (host !== null) {
      
      for (const [k, list] of [...jars]) {
        if (!inProfile(k, namespace)) continue;
        const keep = list.filter((c) => !(c.hostOnly ? c.domain === host : domainMatch(host, c.domain)));
        if (keep.length === list.length) continue;
        cookiesCleared += list.length - keep.length;
        jarsCleared++;
        if (keep.length) jars.set(k, keep);
        else jars.delete(k);
      }
    } else {
      const k = jarKey(id, namespace);
      const list = jars.get(k);
      if (list) {
        cookiesCleared = list.length;
        jars.delete(k);
        jarsCleared = 1;
      }
    }
  }
  if (jarsCleared > 0 && pid === PROFILE_DEFAULT) schedulePersist();
  return { ok: true, jars: jarsCleared, cookies: cookiesCleared };
}

/* ---- persistence ------------------------------------------------------ */

let saveTimer: ReturnType<typeof setTimeout> | null = null;


let persistChain: Promise<void> = Promise.resolve();

function persistDiag(err: unknown): void {
  DIAG.failure({
    category: "STORAGE",
    cause: "failure",
    message: "cookie-jar persistence failed",
    technicalReason: String(err),
  });
}

function runPersist(): Promise<void> {
  persistChain = persistChain.then(jarPersist, jarPersist);
  return persistChain;
}


export async function flushJarPersist(): Promise<void> {
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  try {
    await runPersist();
  } catch (err) {
    persistDiag(err);
  }
}

function schedulePersist(): void {
  if (saveTimer !== null) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    runPersist().catch(persistDiag);
  }, 1000);
}


export async function jarPersist(): Promise<void> {
  
  noteEvictions(
    wasmCore
      ? (JSON.parse(wasmCore.sweep(PROFILE_DEFAULT, Date.now())) as Cookie[])
      : sweepJarLimits(PROFILE_DEFAULT),
    PROFILE_DEFAULT,
  );
  const db = await openDb();
  const entries: Array<[string, Cookie[]]> = wasmCore
    ? (JSON.parse(wasmCore.exportNs(PROFILE_DEFAULT)) as Array<[string, Cookie[]]>)
    : ([...jars].filter(([k]) => !k.includes(SEP)) as Array<[string, Cookie[]]>);
  await idbPut(db, STORE_COOKIES, "jar", entries);
  
  const durable = new Set(entries.map(([k]) => k));
  const ids: Array<[string, string]> = [];
  for (const [id, o] of originById) if (durable.has(id)) ids.push([id, o]);
  await idbPut(db, STORE_COOKIES, "origins", ids);
}


function recordHasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const cc = s.charCodeAt(i);
    if (cc < 0x20 || cc === 0x7f) return true;
  }
  return false;
}


function isStoredCookie(c: unknown): c is Cookie {
  const o = c as Partial<Cookie>;
  return (
    typeof o?.name === "string" &&
    typeof o?.value === "string" &&
    typeof o?.domain === "string" &&
    typeof o?.hostOnly === "boolean" &&
    typeof o?.path === "string" &&
    typeof o?.secure === "boolean" &&
    typeof o?.httpOnly === "boolean" &&
    typeof o?.expires === "number" &&
    typeof o?.created === "number" &&
    !recordHasControlChar(o.name) &&
    !recordHasControlChar(o.value) &&
    !recordHasControlChar(o.domain) &&
    !recordHasControlChar(o.path)
  );
}


export async function jarLoad(): Promise<void> {
  
  try {
    const db = await openDb();
    const rec = (await idbGet(db, STORE_COOKIES, "jar")) as Array<[string, Cookie[]]> | undefined;
    const ids = (await idbGet(db, STORE_COOKIES, "origins")) as Array<[string, string]> | undefined;
    
    const liveTs = new Map(jars);
    jars.clear();
    originById.clear();
    if (Array.isArray(ids)) {
      for (const entry of ids) {
        if (Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "string") {
          originById.set(entry[0], entry[1]);
        }
      }
    }
    
    const oldOrigins = new Map(originById);
    const migrated = new Map<string, string>();
    for (const [id, o] of oldOrigins) {
      try {
        migrated.set(originJarId(o), new URL(o).origin);
      } catch {
        /* drop the corrupt row */
      }
    }
    originById.clear();
    for (const [k, v] of migrated) originById.set(k, v);
    if (Array.isArray(rec)) {
      for (const entry of rec) {
        if (Array.isArray(entry) && typeof entry[0] === "string" && Array.isArray(entry[1])) {
          
          const list = entry[1].filter(isStoredCookie);
          if (!list.length) continue;
          const sep = entry[0].indexOf(SEP);
          const pid = sep < 0 ? "" : entry[0].slice(0, sep);
          const id = sep < 0 ? entry[0] : entry[0].slice(sep + SEP.length);
          const origin = oldOrigins.get(id);
          let newId = id;
          if (origin) {
            try {
              newId = originJarId(origin);
            } catch {
              /* corrupt origin row: keep the stored key as-is */
            }
          }
          if (pid === "") {
            
            jars.set(newId, list);
          } else if (pid.startsWith("client:") || pid.startsWith("legacy:")) {
            
            jars.set(pid + SEP + newId, list);
          } else {
            
            jars.set(namespaceForProfile(pid, null) + SEP + newId, list);
          }
        }
      }
    }
    for (const [k, v] of liveTs) if (!jars.has(k)) jars.set(k, v);
    const core = wasmCore;
    if (core) {
      
      await withWholeJar(() => {
        const live = core.exportAll();
        core.clearAll();
        migrateJarsIntoWasm(core);
        const liveNs = JSON.parse(live) as Record<string, Array<[string, Cookie[]]>>;
        for (const [ns, entries] of Object.entries(liveNs)) {
          if (entries.length) core.mergeNs(ns, JSON.stringify(entries), "keep-newest");
        }
      });
    }
  } catch {
    /* storage unavailable: the jar stays in memory */
  }
}


function validImportKey(k: unknown): k is string {
  return typeof k === "string" && k.length > 0 && !k.includes(SEP);
}


export function jarReplace(entries: Array<[string, unknown[]]>, clientId?: string): void {
  const namespace = namespaceForClient(clientId);
  if (wasmCore) {
    const clean: Array<[string, Cookie[]]> = [];
    for (const entry of entries) {
      if (Array.isArray(entry) && validImportKey(entry[0]) && Array.isArray(entry[1])) {
        const list = entry[1].filter(isStoredCookie);
        if (list.length) clean.push([entry[0], list]);
      }
    }
    wasmCore.replaceNs(namespace, JSON.stringify(clean));
    runPersist().catch(persistDiag);
    return;
  }
  for (const key of [...jars.keys()]) if (inProfile(key, namespace)) jars.delete(key);
  for (const entry of entries) {
    if (Array.isArray(entry) && validImportKey(entry[0]) && Array.isArray(entry[1])) {
      
      const list = entry[1].filter(isStoredCookie);
      if (list.length) jars.set(jarKey(entry[0], namespace), list);
    }
  }
  runPersist().catch(persistDiag);
}


export function jarMerge(
  entries: Array<[string, unknown[]]>,
  rule: JarConflictRule,
  clientId?: string,
): { jars: number; cookies: number; conflicts: number } {
  if (wasmCore) {
    const namespace = namespaceForClient(clientId);
    const clean: Array<[string, Cookie[]]> = [];
    for (const entry of entries) {
      if (!Array.isArray(entry) || !validImportKey(entry[0]) || !Array.isArray(entry[1])) continue;
      const list = entry[1].filter(isStoredCookie);
      if (list.length) clean.push([entry[0], list]);
    }
    const r = JSON.parse(wasmCore.mergeNs(namespace, JSON.stringify(clean), rule)) as { jars: number; cookies: number; conflicts: number };
    runPersist().catch(persistDiag);
    return r;
  }
  let cookies = 0;
  let conflicts = 0;
  const namespace = namespaceForClient(clientId);
  
  const findIdentity = (c: Cookie): { key: string; idx: number; existing: Cookie } | null => {
    let best: { key: string; idx: number; existing: Cookie } | null = null;
    for (const [k, list] of jars) {
      if (!inProfile(k, namespace)) continue;
      for (let i = 0; i < list.length; i++) {
        const x = list[i];
        if (x.name === c.name && x.domain === c.domain && x.hostOnly === c.hostOnly && x.path === c.path) {
          if (!best || x.created < best.existing.created) best = { key: k, idx: i, existing: x };
        }
      }
    }
    return best;
  };
  const touchedKeys = new Set<string>();
  for (const entry of entries) {
    if (!Array.isArray(entry) || !validImportKey(entry[0]) || !Array.isArray(entry[1])) continue;
    const key = entry[0];
    for (const raw of entry[1]) {
      
      if (!isStoredCookie(raw)) continue;
      const c = raw;
      const hit = findIdentity(c);
      if (hit) {
        conflicts++;
        const list = jars.get(hit.key)!;
        if (rule === "import-wins") list[hit.idx] = c;
        else if (rule === "keep-newest" && c.created > list[hit.idx].created) list[hit.idx] = c;
        touchedKeys.add(hit.key);
      } else {
        const k = jarKey(key, namespace);
        const jar = jars.get(k) ?? [];
        jar.push(c);
        jars.set(k, jar);
        cookies++;
        touchedKeys.add(k);
      }
    }
  }
  runPersist().catch(persistDiag);
  return { jars: touchedKeys.size, cookies, conflicts };
}

/** Teardown: cookies do not survive an engine switch. */
export function jarClear(): void {
  jars.clear();
  if (wasmCore) wasmCore.clearAll();
  registry.clear();
  originById.clear();
  clientRoots.clear();
  rootProfiles.clear();
  navHandleRoots.clear();
  unboundClients.clear();
  profile = PROFILE_DEFAULT;
  runPersist().catch(persistDiag);
}


export function cookiesSetEngineHostForTests(h: string | null): void {
  engineHostForTests = h;
}


export function cookiesResetForTests(): void {
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (wasmCore) wasmCore.clearAll();
  wasmCore = null;
  jars.clear();
  engineHostForTests = null;
  registry.clear();
  originById.clear();
  sameSitePolicy = "off";
  profile = PROFILE_DEFAULT;
  clientRoots.clear();
  rootProfiles.clear();
  navHandleRoots.clear();
  unboundClients.clear();
  persistChain = Promise.resolve();
  profilePersistChain = Promise.resolve();
  jarProfilesPromise = null;
  profileRestoreFailed = false;
  globalProfileAssigned = false;
  assignedRoots.clear();
  jarChains.clear();
}


export function isPassChallenge(dest: string): boolean {
  try {
    return new URL(dest).pathname === "/.within.website/x/cmd/anubis/api/pass-challenge";
  } catch {
    return false;
  }
}


/** Wait for queued profile snapshot writes. */
export function jarProfilePersistDrain(): Promise<void> { return profilePersistChain; }
