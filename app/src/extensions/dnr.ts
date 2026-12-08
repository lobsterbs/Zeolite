

import type { ExtensionId } from "./types";
import { openDb, idbGet, idbGetAllKeys, idbPut, idbDelete, STORE_DNR, STORE_FILES } from "./idb";
import { hostPatternsMatch } from "./permissions";

/* ---- quotas (engine-defined, documented) ---- */

export const MAX_NUMBER_OF_DYNAMIC_AND_SESSION_RULES = 5000;
export const GUARANTEED_MINIMUM_STATIC_RULES = 5000;
export const MAX_NUMBER_OF_STATIC_RULESETS = 100;
export const MAX_NUMBER_OF_ENABLED_STATIC_RULESETS = 50;


export const DYNAMIC_RULESET_ID = "_dynamic";
export const SESSION_RULESET_ID = "_session";
export const MAX_NUMBER_OF_DYNAMIC_RULES = 5000;
export const MAX_NUMBER_OF_SESSION_RULES = 5000;
export const MAX_NUMBER_OF_REGEX_RULES = 1000;
export const MAX_NUMBER_OF_DISABLED_STATIC_RULES = 5000;

/* ---- vocabulary ---- */


const RESOURCE_TYPES = new Set([
  "main_frame", "sub_frame", "stylesheet", "script", "image", "imageset",
  "font", "object", "xmlhttprequest", "ping", "csp_report", "media",
  "websocket", "webtransport", "webbundle", "other",
]);


const ACTION_CLASS: Record<string, number> = {
  allow: 0,
  allowAllRequests: 1,
  block: 2,
  upgradeScheme: 3,
  redirect: 4,
  modifyHeaders: 5,
};

/* ---- shapes ---- */

export interface DnrModifyHeaderOp {
  header: string;
  operation: "set" | "remove" | "append";
  value?: string;
}


export interface DnrRequestFacts {
  url: string;
  method: string;
  type: string;
  initiator?: string;
}

/** One static ruleset declared by a manifest. */
export interface DnrRulesetSpec {
  id: string;
  path: string;
  enabled: boolean;
}


export interface DnrExtView {
  id: ExtensionId;
  hosts: string[];
  withHostAccess: boolean;
  enabled: boolean;
  staticRulesets: DnrRulesetSpec[];
}


export type DnrVerdict = { kind: "none" } | { kind: "block" } | { kind: "redirect"; url: string };

export type DnrPermProvider = () => DnrExtView[];


type DnrMatchSource = "session" | "dynamic" | "static";


export interface DnrMatchedRule {
  extensionId: string;
  ruleId: number;
  rulesetId: string;
  source: DnrMatchSource;
  url: string;
  method: string;
  type: string;
  kind: "block" | "redirect";
  redirectUrl?: string;
  timestamp: number;
}


const MATCHED_LOG_MAX = 500;

interface NormRule {
  id: number;
  priority: number;
  actionType:
    | "block"
    | "allow"
    | "modifyHeaders"
    | "redirect"
    | "upgradeScheme"
    | "allowAllRequests";
  redirectUrl: string | null;
  requestHeaders: DnrModifyHeaderOp[];
  responseHeaders: DnrModifyHeaderOp[];
  urlRe: RegExp | null;
  resourceTypes: Set<string> | null;
  domains: string[] | null;
  excludedDomains: Set<string> | null;
  initiatorDomains: string[] | null;
  excludedInitiatorDomains: Set<string> | null;
  requestMethods: Set<string> | null;
  raw: unknown;
  
  rulesetId?: string;
}

/* ---- validation ---- */

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function strDomainArr(v: unknown, field: string): string[] | null {
  if (v === undefined) return null;
  if (!Array.isArray(v)) throw new Error("zeolite: rule condition." + field + " must be an array of strings");
  const out: string[] = [];
  for (const d of v) {
    if (typeof d !== "string" || d.length === 0) {
      throw new Error("zeolite: rule condition." + field + " entries must be non-empty strings");
    }
    out.push(d.toLowerCase());
  }
  return out;
}


export function urlFilterToRegex(filter: string): RegExp {
  const anchoredStart = filter.startsWith("|");
  const anchoredEnd = filter.length > 1 && filter.endsWith("|");
  const body = filter.slice(anchoredStart ? 1 : 0, anchoredEnd ? -1 : undefined);
  let src = "";
  for (const c of body) {
    if (c === "*") src += "[\\s\\S]*";
    else if (c === "^") src += "(?:$|[^\\w\\-.%])";
    else src += c.replace(/[|.*+?^${}()[\]\\]/g, "\\$&");
  }
  return new RegExp((anchoredStart ? "^" : "") + src + (anchoredEnd ? "$" : ""));
}

function validateHeaderOps(v: unknown, field: string): DnrModifyHeaderOp[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new Error("zeolite: rule action." + field + " must be an array");
  const out: DnrModifyHeaderOp[] = [];
  for (const op of v) {
    if (!isObj(op)) throw new Error("zeolite: rule action." + field + " entries must be objects");
    const header = op.header;
    const operation = op.operation;
    const value = op.value;
    if (typeof header !== "string" || header.length === 0) {
      throw new Error("zeolite: rule action." + field + ".header must be a non-empty string");
    }
    if (operation !== "set" && operation !== "remove" && operation !== "append") {
      throw new Error("zeolite: rule action." + field + ".operation must be set, remove or append");
    }
    if (operation !== "remove" && typeof value !== "string") {
      throw new Error("zeolite: rule action." + field + " " + operation + " requires a string value");
    }
    out.push({ header, operation, value: typeof value === "string" ? value : undefined });
  }
  return out;
}


export function validateRule(v: unknown): NormRule {
  if (!isObj(v)) throw new Error("zeolite: rule must be an object");
  const id = v.id;
  if (typeof id !== "number" || !Number.isInteger(id) || id < 1) {
    throw new Error("zeolite: rule.id must be an integer >= 1");
  }
  let priority = 1;
  if (v.priority !== undefined) {
    if (typeof v.priority !== "number" || !Number.isInteger(v.priority) || v.priority < 1) {
      throw new Error("zeolite: rule.priority must be an integer >= 1");
    }
    priority = v.priority;
  }
  const actionRaw = v.action;
  if (!isObj(actionRaw)) throw new Error("zeolite: rule.action must be an object");
  const actionType = actionRaw.type;
  if (
    actionType !== "block" && actionType !== "allow" && actionType !== "modifyHeaders" &&
    actionType !== "redirect" && actionType !== "upgradeScheme" && actionType !== "allowAllRequests"
  ) {
    throw new Error(
      "zeolite: rule.action.type must be block, allow, modifyHeaders, redirect, upgradeScheme or allowAllRequests",
    );
  }
  
  if ((actionType === "upgradeScheme" || actionType === "allowAllRequests") && actionRaw.redirect !== undefined) {
    throw new Error("zeolite: rule action '" + actionType + "' does not take a redirect object");
  }
  
  let redirectUrl: string | null = null;
  if (actionType === "redirect") {
    const rd = actionRaw.redirect;
    if (!isObj(rd)) throw new Error("zeolite: rule action 'redirect' requires a redirect object");
    if (rd.transform !== undefined || rd.regexSubstitution !== undefined) {
      throw new Error("zeolite: rule action 'redirect' supports only an absolute redirect.url; transform and regexSubstitution are not supported");
    }
    if (typeof rd.url !== "string") throw new Error("zeolite: rule action 'redirect'.url must be a string");
    let ru: URL;
    try {
      ru = new URL(rd.url);
    } catch {
      throw new Error("zeolite: rule action 'redirect'.url must be an absolute URL");
    }
    if (ru.protocol !== "https:" && ru.protocol !== "http:") {
      throw new Error("zeolite: rule action 'redirect'.url must be an http(s) URL");
    }
    redirectUrl = rd.url;
  }
  const conditionRaw = v.condition;
  if (conditionRaw !== undefined && !isObj(conditionRaw)) {
    throw new Error("zeolite: rule.condition must be an object");
  }
  const c: Record<string, unknown> = conditionRaw ?? {};
  let urlRe: RegExp | null = null;
  const hasFilter = c.urlFilter !== undefined;
  const hasRegex = c.regexFilter !== undefined;
  if (hasFilter && hasRegex) {
    throw new Error("zeolite: rule condition cannot set both urlFilter and regexFilter");
  }
  if (hasFilter) {
    if (typeof c.urlFilter !== "string") throw new Error("zeolite: rule condition.urlFilter must be a string");
    urlRe = urlFilterToRegex(c.urlFilter);
  } else if (hasRegex) {
    if (typeof c.regexFilter !== "string" || c.regexFilter.length === 0) {
      throw new Error("zeolite: rule condition.regexFilter must be a non-empty string");
    }
    try {
      urlRe = new RegExp(c.regexFilter);
    } catch {
      throw new Error("zeolite: rule condition.regexFilter does not compile");
    }
  }
  let resourceTypes: Set<string> | null = null;
  if (c.resourceTypes !== undefined) {
    if (!Array.isArray(c.resourceTypes) || c.resourceTypes.length === 0) {
      throw new Error("zeolite: rule condition.resourceTypes must be a non-empty array");
    }
    resourceTypes = new Set<string>();
    for (const t of c.resourceTypes) {
      if (typeof t !== "string" || !RESOURCE_TYPES.has(t)) {
        throw new Error("zeolite: rule condition.resourceTypes contains an unknown type: " + JSON.stringify(t));
      }
      resourceTypes.add(t);
    }
  }
  const domains = strDomainArr(c.domains, "domains");
  const excludedDomains = strDomainArr(c.excludedDomains, "excludedDomains");
  const initiatorDomains = strDomainArr(c.initiatorDomains, "initiatorDomains");
  const excludedInitiatorDomains = strDomainArr(c.excludedInitiatorDomains, "excludedInitiatorDomains");
  let requestMethods: Set<string> | null = null;
  if (c.requestMethods !== undefined) {
    if (!Array.isArray(c.requestMethods)) {
      throw new Error("zeolite: rule condition.requestMethods must be an array of strings");
    }
    requestMethods = new Set<string>();
    for (const m of c.requestMethods) {
      if (typeof m !== "string" || m.length === 0) {
        throw new Error("zeolite: rule condition.requestMethods entries must be non-empty strings");
      }
      requestMethods.add(m.toUpperCase());
    }
  }
  return {
    id,
    priority,
    actionType,
    redirectUrl,
    requestHeaders: validateHeaderOps(actionRaw.requestHeaders, "requestHeaders"),
    responseHeaders: validateHeaderOps(actionRaw.responseHeaders, "responseHeaders"),
    urlRe,
    resourceTypes,
    domains,
    excludedDomains: excludedDomains ? new Set(excludedDomains) : null,
    initiatorDomains,
    excludedInitiatorDomains: excludedInitiatorDomains ? new Set(excludedInitiatorDomains) : null,
    requestMethods,
    raw: JSON.parse(JSON.stringify(v)),
  };
}

/* ---- matching ---- */

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}


function domainMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith("." + domain);
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin.toLowerCase();
  } catch {
    return null;
  }
}

function matchRule(r: NormRule, f: DnrRequestFacts): boolean {
  const host = hostOf(f.url);
  if (host === null) return false;
  if (r.urlRe !== null && !r.urlRe.test(f.url)) return false;
  if (r.resourceTypes !== null && !r.resourceTypes.has(f.type)) return false;
  if (r.requestMethods !== null && !r.requestMethods.has(f.method.toUpperCase())) return false;
  if (r.domains !== null && !r.domains.some((d) => domainMatches(host, d))) return false;
  if (r.excludedDomains !== null) {
    for (const d of r.excludedDomains) if (domainMatches(host, d)) return false;
  }
  if (r.initiatorDomains !== null) {
    const initHost = f.initiator ? hostOf(f.initiator) : null;
    if (initHost === null) return false;
    if (!r.initiatorDomains.some((d) => domainMatches(initHost, d))) return false;
  }
  if (r.excludedInitiatorDomains !== null && f.initiator) {
    const initHost = hostOf(f.initiator);
    if (initHost !== null) {
      for (const d of r.excludedInitiatorDomains) if (domainMatches(initHost, d)) return false;
    }
  }
  return true;
}


function parseTestRequest(request: unknown): DnrRequestFacts {
  if (!isObj(request)) throw new Error("zeolite: request must be an object");
  if (typeof request.url !== "string") throw new Error("zeolite: request.url must be a string");
  if (typeof request.type !== "string" || !RESOURCE_TYPES.has(request.type)) {
    throw new Error("zeolite: request.type must be a known resource type");
  }
  const method = request.method === undefined ? "get" : request.method;
  if (typeof method !== "string" || method.length === 0) {
    throw new Error("zeolite: request.method must be a non-empty string");
  }
  if (request.initiator !== undefined && typeof request.initiator !== "string") {
    throw new Error("zeolite: request.initiator must be a string");
  }
  return { url: request.url, method, type: request.type, initiator: request.initiator as string | undefined };
}

function throwBadOptions(): never {
  throw new Error("zeolite: options must be an object");
}

/* ---- #521 slice 3: allowAllRequests frame bypass ---- */


const BYPASS_TTL_MS = 10 * 60_000;
const BYPASS_MAX_ORIGINS = 256;


function upgradeSchemeTarget(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol === "http:") u.protocol = "https:";
  else if (u.protocol === "ws:") u.protocol = "wss:";
  else return null;
  return u.href;
}

/* ---- registry ---- */

interface StaticCacheEntry {
  key: string;
  rules: NormRule[];
  load: Promise<void>;
}

export class DnrRegistry {
  private readonly dynamic = new Map<ExtensionId, Map<number, NormRule>>();
  private readonly session = new Map<ExtensionId, Map<number, NormRule>>();
  
  private readonly enabledStatic = new Map<ExtensionId, Set<string>>();
  
  private readonly disabledStaticRules = new Map<ExtensionId, Map<string, Set<number>>>();
  private readonly staticCache = new Map<ExtensionId, StaticCacheEntry>();
  private provider: DnrPermProvider | null = null;
  
  private hydrated = false;
  private readonly inflight = new Set<Promise<void>>();
  
  private readonly matchedLog: DnrMatchedRule[] = [];
  private readonly matchedListeners = new Set<(m: DnrMatchedRule) => void>();
  
  private readonly frameBypass = new Map<ExtensionId, Map<string, { priority: number; until: number }>>();

  setPermProvider(p: DnrPermProvider): void {
    this.provider = p;
  }

  
  private bestMatch(
    f: DnrRequestFacts,
    v: DnrExtView,
    st: NormRule[] | null,
    bypass: { priority: number } | null,
  ): { rule: NormRule; source: DnrMatchSource } | null {
    let best: NormRule | null = null;
    let bestRank = 0;
    let bestClass = 0;
    let bestSource: DnrMatchSource = "dynamic";
    const consider = (r: NormRule, rank: number): void => {
      if (!matchRule(r, f)) return;
      
      if (bypass !== null && r.priority <= bypass.priority) return;
      const cls = ACTION_CLASS[r.actionType] ?? 9;
      const cur = best;
      if (
        cur === null ||
        r.priority > cur.priority ||
        (r.priority === cur.priority && (cls < bestClass || (cls === bestClass && rank < bestRank)))
      ) {
        best = r;
        bestRank = rank;
        bestClass = cls;
        bestSource = rank === 0 ? "session" : rank === 1 ? "dynamic" : "static";
      }
    };
    for (const r of this.session.get(v.id)?.values() ?? []) consider(r, 0);
    for (const r of this.dynamic.get(v.id)?.values() ?? []) consider(r, 1);
    for (const r of st ?? []) consider(r, 2);
    return best === null ? null : { rule: best, source: bestSource };
  }

  private effectiveEnabled(v: DnrExtView, rs: DnrRulesetSpec): boolean {
    const snap = this.enabledStatic.get(v.id);
    return snap ? snap.has(rs.id) : rs.enabled;
  }

  
  private ensureStatic(v: DnrExtView): StaticCacheEntry {
    const enabled = v.staticRulesets.filter((rs) => this.effectiveEnabled(v, rs));
    const key = enabled.map((rs) => rs.id).sort().join("\u0000");
    const existing = this.staticCache.get(v.id);
    if (existing && existing.key === key) return existing;
    const rules: NormRule[] = [];
    const entry: StaticCacheEntry = { key, rules, load: Promise.resolve() };
    entry.load = (async () => {
      try {
        const db = await openDb();
        for (const rs of enabled) {
          let bytes = await idbGet(db, STORE_FILES, v.id + ":" + rs.path);
          if (!(bytes instanceof Uint8Array)) bytes = await idbGet(db, STORE_FILES, v.id + ":/" + rs.path);
          if (!(bytes instanceof Uint8Array)) continue;
          let parsed: unknown;
          try {
            parsed = JSON.parse(new TextDecoder().decode(bytes));
          } catch {
            continue;
          }
          const arr = Array.isArray(parsed)
            ? parsed
            : isObj(parsed) && Array.isArray(parsed.rules)
              ? (parsed.rules as unknown[])
              : null;
          if (arr === null) continue;
          const disabled = this.disabledStaticRules.get(v.id)?.get(rs.id);
          for (const item of arr) {
            try {
              const nr = validateRule(item);
              
              if (disabled !== undefined && disabled.has(nr.id)) continue;
              nr.rulesetId = rs.id;
              rules.push(nr);
            } catch {
              /* an invalid static rule is silently ignored */
            }
          }
        }
      } catch {
        
      }
    })();
    this.staticCache.set(v.id, entry);
    return entry;
  }

  
  async decideRequestVerdict(f: DnrRequestFacts): Promise<DnrVerdict> {
    const views = this.provider?.() ?? [];
    let redirect: string | null = null;
    for (const v of views) {
      if (!v.enabled) continue;
      const dyn = this.dynamic.get(v.id);
      const ses = this.session.get(v.id);
      let st: NormRule[] | null = null;
      if (v.staticRulesets.length > 0) {
        const entry = this.ensureStatic(v);
        await entry.load;
        st = entry.rules;
      }
      if (!dyn && !ses && !(st && st.length > 0)) continue;
      
      const bypass = this.liveBypass(v, f);
      if (bypass !== null && f.type === "sub_frame") {
        
        this.armBypass(v.id, originOf(f.url), bypass.priority);
      }
      const best = this.bestMatch(f, v, st, bypass);
      if (best === null) continue;
      if (best.rule.actionType === "block") {
        
        if (v.withHostAccess && !hostPatternsMatch(v.hosts, f.url)) continue;
        this.recordMatch(v, best.rule, best.source, f, "block");
        return { kind: "block" };
      }
      
      if (best.rule.actionType === "upgradeScheme" && redirect === null) {
        if (v.withHostAccess && !hostPatternsMatch(v.hosts, f.url)) continue;
        const up = upgradeSchemeTarget(f.url);
        if (up !== null) {
          this.recordMatch(v, best.rule, best.source, f, "redirect", up);
          redirect = up;
        }
      }
      
      if (best.rule.actionType === "allowAllRequests") {
        if (v.withHostAccess && !hostPatternsMatch(v.hosts, f.url)) continue;
        if (f.type === "main_frame" || f.type === "sub_frame") {
          this.armBypass(v.id, originOf(f.url), best.rule.priority);
        }
      }
      if (best.rule.actionType === "redirect" && redirect === null) {
        if (v.withHostAccess && !hostPatternsMatch(v.hosts, f.url)) continue;
        this.recordMatch(v, best.rule, best.source, f, "redirect", best.rule.redirectUrl ?? undefined);
        redirect = best.rule.redirectUrl;
      }
    }
    return redirect !== null ? { kind: "redirect", url: redirect } : { kind: "none" };
  }

  
  async decideRequest(f: DnrRequestFacts): Promise<boolean> {
    return (await this.decideRequestVerdict(f)).kind === "block";
  }

  
  private recordMatch(v: DnrExtView, r: NormRule, source: DnrMatchSource, f: DnrRequestFacts, kind: "block" | "redirect", redirectUrl?: string): void {
    const rec: DnrMatchedRule = {
      extensionId: v.id,
      ruleId: r.id,
      rulesetId: r.rulesetId ?? (source === "dynamic" ? "_dynamic" : source === "session" ? "_session" : "_static"),
      source,
      url: f.url,
      method: f.method,
      type: f.type,
      kind,
      timestamp: Date.now(),
    };
    if (redirectUrl !== undefined) rec.redirectUrl = redirectUrl;
    this.matchedLog.push(rec);
    if (this.matchedLog.length > MATCHED_LOG_MAX) this.matchedLog.shift();
    for (const l of this.matchedListeners) {
      try {
        l(rec);
      } catch {
        /* a broken debug listener is swallowed */
      }
    }
  }

  
  async getMatchedRules(): Promise<DnrMatchedRule[]> {
    return this.matchedLog.slice();
  }

  
  readonly onRuleMatchedDebug = {
    addListener: (l: (m: DnrMatchedRule) => void): void => {
      this.matchedListeners.add(l);
    },
    removeListener: (l: (m: DnrMatchedRule) => void): void => {
      this.matchedListeners.delete(l);
    },
    hasListener: (l: (m: DnrMatchedRule) => void): boolean => this.matchedListeners.has(l),
  };

  /* ---- #521 slice 3: allowAllRequests frame bypass ---- */

  
  private liveBypass(v: DnrExtView, f: DnrRequestFacts): { priority: number; until: number } | null {
    const map = this.frameBypass.get(v.id);
    if (!map || map.size === 0) return null;
    const initOrigin = f.initiator ? originOf(f.initiator) : null;
    if (initOrigin === null) return null;
    const e = map.get(initOrigin);
    if (!e || e.until <= Date.now()) return null;
    return e;
  }

  
  private armBypass(id: ExtensionId, origin: string | null, priority: number): void {
    if (origin === null) return;
    let map = this.frameBypass.get(id);
    if (!map) {
      map = new Map();
      this.frameBypass.set(id, map);
    }
    map.delete(origin);
    map.set(origin, { priority, until: Date.now() + BYPASS_TTL_MS });
    while (map.size > BYPASS_MAX_ORIGINS) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  
  private modifyAllowed(v: DnrExtView, f: DnrRequestFacts): boolean {
    if (!hostPatternsMatch(v.hosts, f.url)) return false;
    if (f.type === "sub_frame" && f.initiator && !hostPatternsMatch(v.hosts, f.initiator)) return false;
    return true;
  }

  private walkHeaderOps(f: DnrRequestFacts, pick: (r: NormRule) => DnrModifyHeaderOp[]): { v: DnrExtView; ops: DnrModifyHeaderOp[] }[] {
    const out: { v: DnrExtView; ops: DnrModifyHeaderOp[] }[] = [];
    for (const v of this.provider?.() ?? []) {
      if (!v.enabled) continue;
      const dyn = this.dynamic.get(v.id);
      const ses = this.session.get(v.id);
      const cached = v.staticRulesets.length > 0 ? this.staticCache.get(v.id) : null;
      if (!dyn && !ses && !(cached && cached.rules.length > 0)) continue;
      const bypass = this.liveBypass(v, f);
      const best = this.bestMatch(f, v, cached ? cached.rules : null, bypass);
      if (best === null || best.rule.actionType !== "modifyHeaders") continue;
      if (!this.modifyAllowed(v, f)) continue;
      const ops = pick(best.rule);
      if (ops.length > 0) out.push({ v, ops });
    }
    return out;
  }

  
  applyRequestHeaders(f: DnrRequestFacts, headers: Headers): void {
    for (const { ops } of this.walkHeaderOps(f, (r) => r.requestHeaders)) applyOps(headers, ops);
  }

  /** Engine hook: same for response headers. */
  applyResponseHeaders(f: DnrRequestFacts, headers: Headers): void {
    for (const { ops } of this.walkHeaderOps(f, (r) => r.responseHeaders)) applyOps(headers, ops);
  }

  

  private parseUpdate(update: unknown): { adds: NormRule[]; removes: number[] } {
    if (!isObj(update)) throw new Error("zeolite: update must be an object");
    const rawAdds = update.addRules === undefined ? [] : update.addRules;
    if (!Array.isArray(rawAdds)) throw new Error("zeolite: addRules must be an array");
    const adds = rawAdds.map(validateRule);
    const seen = new Set<number>();
    for (const r of adds) {
      if (seen.has(r.id)) throw new Error("zeolite: duplicate rule id " + r.id + " in addRules");
      seen.add(r.id);
    }
    const removes: number[] = [];
    const rawRemoves = update.removeRuleIds === undefined ? [] : update.removeRuleIds;
    if (!Array.isArray(rawRemoves)) throw new Error("zeolite: removeRuleIds must be an array");
    for (const id of rawRemoves) {
      if (typeof id !== "number" || !Number.isInteger(id)) {
        throw new Error("zeolite: removeRuleIds entries must be integers");
      }
      removes.push(id);
    }
    return { adds, removes };
  }

  async updateDynamicRules(id: ExtensionId, update: unknown): Promise<void> {
    const { adds, removes } = this.parseUpdate(update);
    const map = this.dynamic.get(id) ?? new Map<number, NormRule>();
    const surviving = new Set(map.keys());
    for (const rid of removes) surviving.delete(rid);
    for (const r of adds) {
      if (surviving.has(r.id)) throw new Error("zeolite: dynamic rule id " + r.id + " already exists");
    }
    const newSize = surviving.size + adds.length;
    const sessionCount = this.session.get(id)?.size ?? 0;
    if (newSize + sessionCount > MAX_NUMBER_OF_DYNAMIC_AND_SESSION_RULES) {
      throw new Error("zeolite: dynamic and session rules exceed the " + MAX_NUMBER_OF_DYNAMIC_AND_SESSION_RULES + " rule quota");
    }
    for (const rid of removes) map.delete(rid);
    for (const r of adds) map.set(r.id, r);
    this.dynamic.set(id, map);
    this.persist(id);
  }

  updateSessionRules(id: ExtensionId, update: unknown): void {
    const { adds, removes } = this.parseUpdate(update);
    const map = this.session.get(id) ?? new Map<number, NormRule>();
    const surviving = new Set(map.keys());
    for (const rid of removes) surviving.delete(rid);
    for (const r of adds) {
      if (surviving.has(r.id)) throw new Error("zeolite: session rule id " + r.id + " already exists");
    }
    const dynamicCount = this.dynamic.get(id)?.size ?? 0;
    if (surviving.size + adds.length + dynamicCount > MAX_NUMBER_OF_DYNAMIC_AND_SESSION_RULES) {
      throw new Error("zeolite: dynamic and session rules exceed the " + MAX_NUMBER_OF_DYNAMIC_AND_SESSION_RULES + " rule quota");
    }
    for (const rid of removes) map.delete(rid);
    for (const r of adds) map.set(r.id, r);
    this.session.set(id, map);
  }

  getDynamicRules(id: ExtensionId): unknown[] {
    const out: unknown[] = [];
    for (const r of this.dynamic.get(id)?.values() ?? []) out.push(JSON.parse(JSON.stringify(r.raw)));
    return out;
  }

  getSessionRules(id: ExtensionId): unknown[] {
    const out: unknown[] = [];
    for (const r of this.session.get(id)?.values() ?? []) out.push(JSON.parse(JSON.stringify(r.raw)));
    return out;
  }

  async updateEnabledRulesets(id: ExtensionId, update: unknown): Promise<void> {
    if (!isObj(update)) throw new Error("zeolite: update must be an object");
    const view = (this.provider?.() ?? []).find((v) => v.id === id) ?? null;
    const known = view ? new Set(view.staticRulesets.map((rs) => rs.id)) : new Set<string>();
    let set = this.enabledStatic.get(id);
    if (!set) {
      set = new Set<string>();
      if (view) {
        for (const rs of view.staticRulesets) if (rs.enabled) set.add(rs.id);
      }
    }
    const next = new Set(set);
    const checkIds = (v: unknown, field: string): void => {
      if (v === undefined) return;
      if (!Array.isArray(v)) throw new Error("zeolite: " + field + " must be an array of strings");
      for (const rid of v) {
        if (typeof rid !== "string" || !known.has(rid)) {
          throw new Error("zeolite: unknown static ruleset id " + JSON.stringify(rid));
        }
        if (field === "enableRulesetIds") next.add(rid);
        else next.delete(rid);
      }
    };
    checkIds(update.disableRulesetIds, "disableRulesetIds");
    checkIds(update.enableRulesetIds, "enableRulesetIds");
    if (next.size > MAX_NUMBER_OF_ENABLED_STATIC_RULESETS) {
      throw new Error("zeolite: enabled static rulesets exceed the " + MAX_NUMBER_OF_ENABLED_STATIC_RULESETS + " ruleset quota");
    }
    this.enabledStatic.set(id, next);
    this.staticCache.delete(id);
    this.persist(id);
  }

  /** Chrome's getEnabledRulesets shape: ruleset id to disabled flag. */
  getEnabledRulesets(id: ExtensionId): Record<string, { disabled: boolean }> {
    const view = (this.provider?.() ?? []).find((v) => v.id === id) ?? null;
    const out: Record<string, { disabled: boolean }> = {};
    if (!view) return out;
    for (const rs of view.staticRulesets) out[rs.id] = { disabled: !this.effectiveEnabled(view, rs) };
    return out;
  }

  async getAvailableStaticRuleCount(id: ExtensionId): Promise<number> {
    const view = (this.provider?.() ?? []).find((v) => v.id === id) ?? null;
    if (!view || view.staticRulesets.length === 0) return GUARANTEED_MINIMUM_STATIC_RULES;
    const entry = this.ensureStatic(view);
    await entry.load;
    return Math.max(0, GUARANTEED_MINIMUM_STATIC_RULES - entry.rules.length);
  }

  

  
  isRegexSupported(regexValue: unknown, _caseSensitive?: unknown): { isSupported: boolean; reason?: string } {
    if (typeof regexValue !== "string") {
      return { isSupported: false, reason: "regexValue must be a string" };
    }
    if (regexValue.length === 0) {
      return { isSupported: false, reason: "regexFilter must be a non-empty string" };
    }
    try {
      void new RegExp(regexValue);
      return { isSupported: true };
    } catch (e) {
      return { isSupported: false, reason: String((e as Error).message ?? e) };
    }
  }

  
  private knownRulesets(id: ExtensionId): Set<string> {
    const view = (this.provider?.() ?? []).find((v) => v.id === id) ?? null;
    return new Set(view ? view.staticRulesets.map((rs) => rs.id) : []);
  }

  
  async updateStaticRules(id: ExtensionId, update: unknown): Promise<void> {
    if (!isObj(update)) throw new Error("zeolite: update must be an object");
    const rulesetId = update.rulesetId;
    if (typeof rulesetId !== "string" || rulesetId.length === 0) {
      throw new Error("zeolite: update.rulesetId must be a non-empty string");
    }
    const known = this.knownRulesets(id);
    if (!known.has(rulesetId)) {
      throw new Error("zeolite: unknown static ruleset id " + JSON.stringify(rulesetId));
    }
    const idsOf = (v: unknown, field: string): number[] => {
      if (v === undefined) return [];
      if (!Array.isArray(v)) throw new Error("zeolite: " + field + " must be an array of integers");
      for (const n of v) {
        if (typeof n !== "number" || !Number.isInteger(n)) {
          throw new Error("zeolite: " + field + " entries must be integers");
        }
      }
      return v as number[];
    };
    const disable = idsOf(update.disableRuleIds, "disableRuleIds");
    const enable = idsOf(update.enableRuleIds, "enableRuleIds");
    const overlap = disable.filter((n) => enable.includes(n));
    if (overlap.length > 0) {
      throw new Error("zeolite: rule id " + overlap[0] + " cannot be disabled and enabled in one update");
    }
    const perExt = this.disabledStaticRules.get(id) ?? new Map<string, Set<number>>();
    const set = new Set(perExt.get(rulesetId) ?? []);
    for (const n of enable) set.delete(n);
    for (const n of disable) set.add(n);
    if (set.size > MAX_NUMBER_OF_DISABLED_STATIC_RULES) {
      throw new Error("zeolite: disabled static rules exceed the " + MAX_NUMBER_OF_DISABLED_STATIC_RULES + " rule quota");
    }
    perExt.set(rulesetId, set);
    this.disabledStaticRules.set(id, perExt);
    this.staticCache.delete(id);
    this.persist(id);
  }

  
  getDisabledRuleIds(id: ExtensionId, options: unknown): { rulesetIds: number[] } {
    if (!isObj(options) || typeof options.rulesetId !== "string" || options.rulesetId.length === 0) {
      throw new Error("zeolite: options.rulesetId must be a non-empty string");
    }
    const known = this.knownRulesets(id);
    if (!known.has(options.rulesetId)) {
      throw new Error("zeolite: unknown static ruleset id " + JSON.stringify(options.rulesetId));
    }
    const set = this.disabledStaticRules.get(id)?.get(options.rulesetId);
    return { rulesetIds: set ? [...set].sort((a, b) => a - b) : [] };
  }

  
  async testMatchOutcome(
    id: ExtensionId,
    request: unknown,
    options?: unknown,
  ): Promise<{ effect: string; matchedRules: Array<{ ruleId: number; rulesetId: string }> }> {
    const f = parseTestRequest(request);
    const includeOthers = options === undefined
      ? false
      : isObj(options)
        ? options.includeOtherExtensions === true
        : throwBadOptions();
    const views = (this.provider?.() ?? []).filter((v) => v.enabled && (includeOthers || v.id === id));
    const matched: Array<{ ruleId: number; rulesetId: string }> = [];
    let effect = "none";
    const rank: Record<string, number> = {
      block: 5, upgradeScheme: 4, redirect: 3, modifyHeaders: 2, allow: 1, none: 0,
    };
    for (const v of views) {
      let st: NormRule[] | null = null;
      if (v.staticRulesets.length > 0) {
        const entry = this.ensureStatic(v);
        await entry.load;
        st = entry.rules;
      }
      if (!this.dynamic.get(v.id) && !this.session.get(v.id) && !(st && st.length > 0)) continue;
      const best = this.bestMatch(f, v, st, null);
      if (best === null) continue;
      const act = best.rule.actionType;
      const eff = act === "allow" || act === "allowAllRequests" ? "allow" : act;
      matched.push({
        ruleId: best.rule.id,
        rulesetId:
          best.source === "session" ? SESSION_RULESET_ID : best.source === "dynamic" ? DYNAMIC_RULESET_ID : (best.rule.rulesetId ?? ""),
      });
      if (rank[eff] > rank[effect]) effect = eff;
    }
    return { effect, matchedRules: matched };
  }

  /* ---- persistence (#594's alarms pattern) ---- */

  private persist(id: ExtensionId): void {
    if (!this.hydrated) {
      /* pre-hydration writes would clobber boot state with partials */
      return;
    }
    const p = openDb()
      .then((db) =>
        idbPut(db, STORE_DNR, id, {
          dynamic: this.getDynamicRules(id),
          
          enabledStatic: this.enabledStatic.has(id) ? [...this.enabledStatic.get(id)!] : null,
          disabledStatic: [...(this.disabledStaticRules.get(id)?.entries() ?? [])].map(
            ([rs, ids]) => [rs, [...ids]] as const,
          ),
        }),
      )
      .catch(() => undefined);
    this.inflight.add(p);
    void p.finally(() => {
      this.inflight.delete(p);
    });
  }

  
  async hydrate(): Promise<void> {
    if (this.hydrated) return;
    this.hydrated = true; /* set first: mutations from here on persist */
    try {
      const db = await openDb();
      const keys = await idbGetAllKeys(db, STORE_DNR);
      for (const extId of keys) {
        const rec = await idbGet(db, STORE_DNR, extId);
        if (!isObj(rec)) continue;
        const dynamic = Array.isArray(rec.dynamic) ? rec.dynamic : [];
        const map = new Map<number, NormRule>();
        for (const item of dynamic) {
          try {
            const r = validateRule(item);
            map.set(r.id, r);
          } catch {
            /* a corrupted persisted rule is skipped, never trusted */
          }
        }
        if (map.size > 0) this.dynamic.set(extId, map);
        const enabled = Array.isArray(rec.enabledStatic) ? rec.enabledStatic : [];
        
        if (rec.enabledStatic !== null && enabled.every((e) => typeof e === "string")) {
          this.enabledStatic.set(extId, new Set(enabled as string[]));
        }
        
        if (Array.isArray(rec.disabledStatic)) {
          const perExt = new Map<string, Set<number>>();
          for (const pair of rec.disabledStatic) {
            if (!Array.isArray(pair) || pair.length !== 2) continue;
            const [rs, ids] = pair as [unknown, unknown];
            if (typeof rs !== "string" || !Array.isArray(ids)) continue;
            if (!ids.every((n) => typeof n === "number" && Number.isInteger(n))) continue;
            perExt.set(rs, new Set(ids as number[]));
          }
          if (perExt.size > 0) this.disabledStaticRules.set(extId, perExt);
        }
      }
    } catch {
      /* no IndexedDB: in-memory rules only, the pre-persist behavior */
    }
  }

  /** Engine hook: drop everything an extension owned (uninstall). */
  async drop(id: ExtensionId): Promise<void> {
    this.dynamic.delete(id);
    this.session.delete(id);
    this.enabledStatic.delete(id);
    this.disabledStaticRules.delete(id);
    this.staticCache.delete(id);
    this.frameBypass.delete(id);
    try {
      const db = await openDb();
      await idbDelete(db, STORE_DNR, id);
    } catch {
      /* store gone; memory is already dropped */
    }
  }

  /** Tests: await every in-flight persistence write. */
  async flushForTests(): Promise<void> {
    while (this.inflight.size > 0) await Promise.all([...this.inflight]);
  }

  
  resetForTests(): void {
    this.dynamic.clear();
    this.session.clear();
    this.enabledStatic.clear();
    this.disabledStaticRules.clear();
    this.staticCache.clear();
    this.provider = null;
    this.hydrated = false;
    this.inflight.clear();
    this.matchedLog.length = 0;
    this.matchedListeners.clear();
    this.frameBypass.clear();
  }
}

function applyOps(headers: Headers, ops: DnrModifyHeaderOp[]): void {
  for (const op of ops) {
    if (op.operation === "remove") headers.delete(op.header);
    else if (op.operation === "set") headers.set(op.header, op.value ?? "");
    else {
      const prev = headers.get(op.header);
      headers.set(op.header, prev !== null ? prev + ", " + (op.value ?? "") : (op.value ?? ""));
    }
  }
}

export const DNR = new DnrRegistry();
