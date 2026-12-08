

const MAX_POLICY_BYTES = 8192;
const MAX_DIRECTIVES = 64;
const MAX_SOURCES = 64;
const CLIENTS_CAP = 256;


const FETCH_DIRECTIVES = new Set([
  "script-src", "style-src", "img-src", "font-src", "media-src", "connect-src",
]);

const DEST_DIRECTIVE: Record<string, string> = {
  script: "script-src",
  style: "style-src",
  image: "img-src",
  font: "font-src",
  media: "media-src",
  audio: "media-src",
  video: "media-src",
  track: "media-src",
  empty: "connect-src",
};

export interface CspSource {
  k: "self" | "any" | "scheme" | "host";
  scheme?: string;
  host?: string;
  wildcard?: boolean;
  port?: string;
  path?: string;
}

export interface CspEnginePlan {
  selfOrigin: string;
  pageScheme: string;
  /** Fully evaluable directives, in policy order. */
  enforced: string[];
  
  unsupported: string[];
  sources: Map<string, CspSource[]>;
  defaultSrc: CspSource[] | null;
}

export function emptyCspPlan(selfOrigin: string, pageScheme: string): CspEnginePlan {
  return {
    selfOrigin,
    pageScheme,
    enforced: [],
    unsupported: [],
    sources: new Map(),
    defaultSrc: null,
  };
}


const IGNORED_KEYWORDS = new Set([
  "'none'",
  "'unsafe-inline'",
  "'unsafe-eval'",
  "'wasm-unsafe-eval'",
  "'unsafe-hashes'",
  "'report-sample'",
]);


const NON_NETWORK_SCHEMES = new Set([
  "data", "blob", "filesystem", "mediastream",
]);

type TokenVerdict =
  | { ok: true; src?: CspSource }
  | { ok: false; ignore: true }
  | { ok: false; unverifiable: true };

function parseToken(tok: string): TokenVerdict {
  if (IGNORED_KEYWORDS.has(tok)) return { ok: false, ignore: true };
  if (tok === "'self'") return { ok: true, src: { k: "self" } };
  if (tok === "'strict-dynamic'" || tok === "'allow'" || tok.startsWith("'nonce-"))
    return { ok: false, unverifiable: true };
  if (tok === "*") return { ok: true, src: { k: "any" } };
  
  if (!tok.startsWith("'") && /^sha(?:256|384|512)-[A-Za-z0-9+/=]+$/.test(tok))
    return { ok: false, unverifiable: true };
  /* Scheme-only source. */
  if (/^[a-z][a-z0-9+.-]*:$/i.test(tok)) {
    const scheme = tok.slice(0, -1).toLowerCase();
    // #722: CSP3 scheme sources - http/https plus ws/wss.
    if (scheme === "http" || scheme === "https" || scheme === "ws" || scheme === "wss")
      return { ok: true, src: { k: "scheme", scheme } };
    return { ok: false, ignore: true };
  }
  /* Host source: [scheme://]host[:port][/path]. */
  const m = tok.match(/^(?:([a-z][a-z0-9+.-]*)?:\/\/)?([^/:]+)(?::(\*|\d+))?(\/.*)?$/i);
  if (!m) return { ok: false, unverifiable: true };
  const [, scheme, host, port, path] = m;
  if (scheme !== undefined) {
    const s = scheme.toLowerCase();
    if (s !== "http" && s !== "https" && s !== "ws" && s !== "wss") return { ok: false, ignore: true };
  }
  if (host === "*") return { ok: true, src: { k: "any" } };
  let wildcard = false;
  let h = host.toLowerCase();
  if (h.startsWith("*.")) {
    wildcard = true;
    h = h.slice(2);
  }
  /* IPv6 literals and anything unusual stay unverifiable. */
  if (!/^[a-z0-9.-]+$/.test(h) || h.length === 0) return { ok: false, unverifiable: true };
  if (h.includes("*")) return { ok: false, unverifiable: true };
  return {
    ok: true,
    src: {
      k: "host",
      scheme: scheme ? scheme.toLowerCase() : undefined,
      host: h,
      wildcard,
      port,
      path,
    },
  };
}

function parseSourceList(tokens: string[]): { sources: CspSource[] } | { unverifiable: true } {
  const out: CspSource[] = [];
  for (const tok of tokens) {
    const v = parseToken(tok);
    if (!v.ok) {
      if ("ignore" in v) continue;
      return { unverifiable: true };
    }
    if (v.src) out.push(v.src);
  }
  return { sources: out };
}


import { activeSeam } from "./seam";

export function planEngineCsp(raw: string, docUrl: string): CspEnginePlan {
  const w = activeSeam();
  if (w) {
    try {
      
      const j = JSON.parse(w.planEngineCsp(raw, docUrl)) as {
        selfOrigin: string;
        pageScheme: string;
        enforced: string[];
        unsupported: string[];
        sources: Record<string, CspSource[]>;
        defaultSrc: CspSource[] | null;
      };
      return {
        selfOrigin: j.selfOrigin,
        pageScheme: j.pageScheme,
        enforced: j.enforced,
        unsupported: j.unsupported,
        sources: new Map(Object.entries(j.sources)),
        defaultSrc: j.defaultSrc,
      };
    } catch {
      
    }
  }
  let selfOrigin = "";
  let pageScheme = "https:";
  try {
    const u = new URL(docUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return emptyCspPlan("", "https:");
    selfOrigin = u.origin;
    pageScheme = u.protocol;
  } catch {
    return emptyCspPlan("", "https:");
  }
  const plan = emptyCspPlan(selfOrigin, pageScheme);
  if (!raw.trim() || /[\x00-\x1f\x7f,]/.test(raw) || raw.length > MAX_POLICY_BYTES)
    return plan;
  const parts = raw.split(";");
  if (parts.length > MAX_DIRECTIVES + 1) return plan;
  const seen = new Set<string>();
  for (const part of parts) {
    const directive = part.trim();
    if (!directive) continue;
    const tokens = directive.split(/\s+/);
    const name = tokens[0].toLowerCase();
    if (!/^[a-z][a-z0-9-]*$/.test(name)) return emptyCspPlan(selfOrigin, pageScheme);
    if (seen.has(name)) return emptyCspPlan(selfOrigin, pageScheme);
    seen.add(name);
    
    if (tokens.length < 2) continue;
    
    if (tokens.length - 1 > MAX_SOURCES) {
      plan.unsupported.push(name);
      continue;
    }
    if (!FETCH_DIRECTIVES.has(name) && name !== "default-src") continue;
    const list = parseSourceList(tokens.slice(1));
    if ("unverifiable" in list) {
      plan.unsupported.push(name);
      continue;
    }
    if (name === "default-src") {
      plan.defaultSrc = list.sources;
      continue;
    }
    plan.sources.set(name, list.sources);
    plan.enforced.push(name);
  }
  return plan;
}

/** CSP3 host-source matching against the decoded upstream URL. */

const SCHEME_DEFAULT_PORTS: Record<string, string> = { "http": "80", "https": "443", "ws": "80", "wss": "443" };


export function schemeSourceMatches(source: string, urlScheme: string): boolean {
  if (source === urlScheme) return true;
  if (source === "http") return urlScheme === "https";
  if (source === "ws") return urlScheme === "wss" || urlScheme === "http" || urlScheme === "https";
  if (source === "wss") return urlScheme === "https";
  return false;
}

export function sourceMatches(s: CspSource, u: URL, plan: CspEnginePlan): boolean {
  if (s.k === "self") {
    if (u.origin === plan.selfOrigin) return true;
    
    if (plan.pageScheme !== "http:" || u.protocol !== "https:") return false;
    const so = new URL(plan.selfOrigin);
    return u.hostname === so.hostname && (so.port === "" ? u.port === "" : u.port === so.port);
  }
  if (s.k === "any") return u.protocol === "http:" || u.protocol === "https:";
  if (s.k === "scheme") return schemeSourceMatches(s.scheme!, u.protocol.replace(/:$/, ""));
  /* host */
  if (!schemeSourceMatches(s.scheme ?? plan.pageScheme.replace(/:$/, ""), u.protocol.replace(/:$/, ""))) return false;
  const uh = u.hostname.toLowerCase();
  const hostOk = s.wildcard
    ? uh.endsWith("." + s.host!)
    : uh === s.host!;
  if (!hostOk) return false;
  if (s.port === undefined) {
    
    if (u.port !== "") return false;
  } else if (s.port !== "*") {
    const sp = s.port === SCHEME_DEFAULT_PORTS[s.scheme ?? plan.pageScheme.replace(/:$/, "")] ? "" : s.port;
    if (u.port !== sp) return false;
  }
  if (s.path !== undefined) {
    if (s.path.endsWith("/")) {
      if (!u.pathname.startsWith(s.path)) return false;
    } else if (u.pathname !== s.path) return false;
  }
  return true;
}

/* ---- per-client plan registry (memory-only, like #531/#33) ---- */

export interface CspRegistry {
  clients: Map<string, CspEnginePlan>;
}

export function newCspRegistry(): CspRegistry {
  return { clients: new Map() };
}

export function cspSetClient(reg: CspRegistry, clientId: string, plan: CspEnginePlan): void {
  if (!clientId) return;
  if (reg.clients.size >= CLIENTS_CAP && !reg.clients.has(clientId)) {
    const oldest = reg.clients.keys().next().value;
    if (oldest !== undefined) reg.clients.delete(oldest);
  }
  reg.clients.set(clientId, plan);
}


export function cspClearClient(reg: CspRegistry, clientId: string | undefined): void {
  if (clientId) reg.clients.delete(clientId);
}

export interface CspGateDecision {
  blocked: boolean;
  
  directive?: string;
}


export function cspGate(
  reg: CspRegistry,
  clientId: string | undefined,
  dest: string,
  absUrl: string,
): CspGateDecision {
  const directive = DEST_DIRECTIVE[dest];
  if (!directive || !clientId) return { blocked: false };
  const plan = reg.clients.get(clientId);
  if (!plan || (!plan.sources.size && !plan.defaultSrc)) return { blocked: false };
  let u: URL;
  try {
    u = new URL(absUrl);
  } catch {
    return { blocked: false };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return { blocked: false };
  
  if (u.origin === plan.selfOrigin) return { blocked: false, directive };
  
  if (u.pathname.startsWith("/cdn-cgi/")) return { blocked: false };
  const explicit = plan.sources.get(directive);
  if (explicit) {
    for (const s of explicit) if (sourceMatches(s, u, plan)) return { blocked: false, directive };
    return { blocked: true, directive };
  }
  
  if (plan.unsupported.includes(directive)) return { blocked: false, directive };
  if (plan.defaultSrc) {
    for (const s of plan.defaultSrc) if (sourceMatches(s, u, plan)) return { blocked: false, directive: "default-src" };
    return { blocked: true, directive: "default-src" };
  }
  return { blocked: false };
}


export function engineCspMarker(plan: CspEnginePlan): string | null {
  const segs: string[] = [];
  
  const enforced = [...plan.enforced, ...(plan.defaultSrc ? ["default-src"] : [])];
  if (enforced.length) segs.push("engine " + enforced.join(","));
  if (plan.unsupported.length) segs.push("engine-unsupported " + plan.unsupported.join(","));
  return segs.length ? segs.join("; ") : null;
}

