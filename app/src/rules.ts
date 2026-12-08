

import { parseKdl, type KdlNode } from "./kdl";
import { activeSeam } from "./seam";
import { ghosteryBlock, type GhosteryRedirect } from "./ghostery";

export type { GhosteryRedirect };

export type ResourceType =
  | "document"
  | "script"
  | "style"
  | "image"
  | "font"
  | "media"
  | "websocket"
  | "worker"
  | "manifest"
  | "eventsource"
  | "wasm"
  | "fetch"
  | "other";

export interface HostEntry {
  host: string;
  /** Resource-type filter; omitted means all types. */
  types?: ResourceType[];
}

export interface RewriteEntry {
  from: string;
  to: string;
  types?: ResourceType[];
}

export interface ModifyEntry {
  host: string;
  headers: Record<string, string>;
  types?: ResourceType[];
}

export interface RulesData {
  block?: HostEntry[];
  allow?: HostEntry[];
  rewrite?: RewriteEntry[];
  modify?: ModifyEntry[];
}

export interface RuleDecision {
  action: "block" | "allow" | "pass";
  /** Rewritten destination URL, when a rewrite rule matched. */
  url?: string;
  /** Header modifications to merge into the outgoing request. */
  headers?: Record<string, string>;
  /** Matched block/allow host or filter label, for diagnostics. */
  matched?: string;
  /** Local response for a Ghostery $redirect rule. */
  ghosteryRedirect?: GhosteryRedirect;
}

interface CompiledHost {
  host: string;
  types: Set<ResourceType> | null;
}

export interface CompiledRules {
  block: CompiledHost[];
  allow: CompiledHost[];
  rewrite: { from: string; to: string; types: Set<ResourceType> | null; fromUrl: URL | null }[];
  modify: { host: string; headers: Record<string, string>; types: Set<ResourceType> | null }[];
}

function compileHosts(list?: HostEntry[]): CompiledHost[] {
  return (list ?? [])
    .filter((e) => typeof e?.host === "string" && e.host.length > 0)
    .map((e) => ({
      host: e.host.toLowerCase().replace(/^\*\./, ""),
      types: e.types?.length ? new Set(e.types) : null,
    }));
}


export function compileRules(data: RulesData | null | undefined): CompiledRules {
  return {
    block: compileHosts(data?.block),
    allow: compileHosts(data?.allow),
    rewrite: (data?.rewrite ?? [])
      .filter((r) => r?.from && r?.to)
      .map((r) => {
        let fromUrl: URL | null = null;
        try {
          fromUrl = new URL(r.from);
        } catch {
          /* path-shaped from: the raw string semantics below */
        }
        return { from: r.from, to: r.to, types: r.types?.length ? new Set(r.types) : null, fromUrl };
      }),
    modify: (data?.modify ?? [])
      .filter((m) => m?.host && m.headers)
      .map((m) => ({
        host: m.host.toLowerCase(),
        headers: m.headers,
        types: m.types?.length ? new Set(m.types) : null,
      })),
  };
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}


function undotHost(h: string): string {
  return h.endsWith(".") ? h.slice(0, -1) : h;
}

function matchesHost(entry: CompiledHost, host: string): boolean {
  const h = undotHost(host);
  const e = undotHost(entry.host);
  return h === e || h.endsWith("." + e);
}

function typeOk(types: Set<ResourceType> | null, rtype: ResourceType): boolean {
  return !types || types.has(rtype);
}

let rulesEnabled = true;


export function setRulesEnabled(enabled: boolean): void {
  rulesEnabled = enabled;
}


export function isRulesEnabled(): boolean {
  return rulesEnabled;
}


export function allowlistedHostFor(
  r: CompiledRules,
  url: string,
  rtype: ResourceType = "document",
): string | null {
  const host = hostOf(url);
  if (!host) return null;
  for (const e of r.allow) {
    if (matchesHost(e, host) && typeOk(e.types, rtype)) return e.host;
  }
  return null;
}


export function applyRules(
  r: CompiledRules,
  url: string,
  rtype: ResourceType,
  sourceUrl?: string,
  destination?: string,
): RuleDecision {
  const dec: RuleDecision = { action: "pass" };
  if (!rulesEnabled) return dec;
  const host = hostOf(url);
  if (!host) return dec;
  for (const e of r.allow) {
    if (matchesHost(e, host) && typeOk(e.types, rtype)) {
      dec.action = "allow";
      dec.matched = e.host;
      break;
    }
  }
  
  if (dec.action !== "allow" && siteOverrideFor(url)?.adblock !== false) {
    for (const e of r.block) {
      if (matchesHost(e, host) && typeOk(e.types, rtype)) {
        dec.action = "block";
        dec.matched = e.host;
        break;
      }
    }
    if (dec.action === "pass") {
      const ghosteryDecision = ghosteryBlock(url, rtype, sourceUrl, destination);
      if (ghosteryDecision) {
        dec.action = "block";
        dec.matched = "Ghostery: " + ghosteryDecision.host;
        dec.ghosteryRedirect = ghosteryDecision.redirect;
      }
    }
  }
  let u = url;
  for (const e of r.rewrite) {
    if (!u.startsWith(e.from)) continue;
    
    if (e.fromUrl && hostOf(u) !== e.fromUrl.hostname) continue;
    if (typeOk(e.types, rtype)) {
      u = e.to + u.slice(e.from.length);
      dec.url = u;
    }
  }
  for (const e of r.modify) {
    if (matchesHost({ host: e.host, types: e.types }, host) && typeOk(e.types, rtype)) {
      dec.headers = { ...(dec.headers ?? {}), ...e.headers };
    }
  }
  return dec;
}


function typesOf(node: KdlNode): ResourceType[] | undefined {
  const t = node.children.find((c) => c.name === "types");
  return t ? t.args.filter((a): a is ResourceType => typeof a === "string") : undefined;
}


function parseRulesKdl(doc: KdlNode[]): RulesData {
  const data: RulesData = {};
  for (const node of doc) {
    const host = node.args[0];
    if (node.name === "block" || node.name === "allow") {
      if (typeof host !== "string" || host.length === 0) continue;
      const entry: HostEntry = { host, types: typesOf(node) };
      if (node.name === "block") {
        if (!data.block) data.block = [];
        data.block.push(entry);
      } else {
        if (!data.allow) data.allow = [];
        data.allow.push(entry);
      }
    } else if (node.name === "rewrite") {
      const to = node.args[1];
      if (typeof host !== "string" || typeof to !== "string" || !host || !to) continue;
      if (!data.rewrite) data.rewrite = [];
      data.rewrite.push({ from: host, to, types: typesOf(node) });
    } else if (node.name === "modify") {
      if (typeof host !== "string" || host.length === 0) continue;
      const headers: Record<string, string> = {};
      for (const c of node.children) {
        if (c.name !== "header") continue;
        const n = c.args[0];
        const v = c.args[1];
        if (typeof n === "string" && typeof v === "string") headers[n] = v;
      }
      if (!data.modify) data.modify = [];
      data.modify.push({ host, headers, types: typesOf(node) });
    }
  }
  return data;
}

let cached: Promise<CompiledRules> | null = null;
let doctorState: "not-loaded" | "loaded" | "missing" | "invalid" | "unavailable" = "not-loaded";
export function rulesDoctorState(): typeof doctorState { return doctorState; }


export function loadRules(): Promise<CompiledRules> {
  if (!cached) {
    cached = (async () => {
      let parsing = false;
      try {
        const resp = await fetch("/rules.kdl", { cache: "no-cache" });
        
        if (resp.status >= 500) cached = null;
        if (!resp.ok) { doctorState = resp.status === 404 ? "missing" : "unavailable"; return compileRules(null); }
        const body = await resp.text();
        parsing = true;
        const w = activeSeam();
        let data: RulesData;
        if (w) {
          const j = w.parseRulesKdl(body);
          if (j === null) throw new Error("rules kdl parse failed");
          data = JSON.parse(j) as RulesData;
        } else {
          data = parseRulesKdl(parseKdl(body));
        }
        const result = compileRules(data);
        doctorState = "loaded";
        return result;
      } catch {
        doctorState = parsing ? "invalid" : "unavailable";
        cached = null;
        return compileRules(null);
      }
    })();
  }
  return cached;
}



export interface SiteOverrideEntry {
  host: string;
  
  adblock?: boolean;
  
  ua?: string | null;
}

let overrides: SiteOverrideEntry[] = [];
let defaultUa: string | null = null;


export function setSiteOverrides(
  list: SiteOverrideEntry[] | null | undefined,
  ua?: unknown,
): number {
  const l = Array.isArray(list) ? list : [];
  overrides = l
    .filter((e) => typeof e?.host === "string" && e.host.length > 0)
    .map((e) => ({
      host: e.host.toLowerCase().replace(/^\*\./, ""),
      adblock: typeof e.adblock === "boolean" ? e.adblock : undefined,
      ua: typeof e.ua === "string" && e.ua.length > 0 ? e.ua : undefined,
    }));
  defaultUa = typeof ua === "string" && ua.length > 0 ? ua : null;
  return overrides.length;
}


export function siteOverrideFor(url: string): SiteOverrideEntry | null {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
  let best: SiteOverrideEntry | null = null;
  const h = undotHost(host); // #621: dotted spelling is the same host
  for (const o of overrides) {
    const oh = undotHost(o.host);
    if (h === oh || h.endsWith("." + oh)) {
      if (!best || o.host.length > best.host.length) best = o;
    }
  }
  return best;
}


export function siteUaFor(url: string): string | null {
  return siteOverrideFor(url)?.ua ?? defaultUa;
}

/** Tests only: drop the memoized rules and re-enable. */
export function rulesResetForTests(): void {
  cached = null;
  doctorState = "not-loaded";
  rulesEnabled = true;
  overrides = [];
  defaultUa = null;
}
