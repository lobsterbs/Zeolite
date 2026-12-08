

import { parseKdl, type KdlNode } from "./kdl";
import { DIAG } from "./diag";
import type { ResourceType } from "./rules";

export interface PolicyRule {
  id: string;
  /** Higher wins; equal priority: the later rule wins. */
  priority: number;
  
  host: string | null;
  /** URL pathname prefix; null matches all paths. */
  path: string | null;
  /** Resource-type filter; null matches all types. */
  types: Set<ResourceType> | null;
  /** Short operator explanation for diagnostics. */
  reason: string | null;
  
  route: "rewrite" | "native" | "relay" | "wisp";
}

export interface CompiledPolicy {
  rules: PolicyRule[];
}

const KNOWN_TYPES: ReadonlySet<string> = new Set([
  "document",
  "script",
  "style",
  "image",
  "font",
  "media",
  "websocket",
  "worker",
  "manifest",
  "eventsource",
  "wasm",
  "fetch",
  "other",
]);

function child(node: KdlNode, name: string): KdlNode | undefined {
  return node.children.find((c) => c.name === name);
}

function matchProp(ruleId: string, key: string, v: unknown): string | null {
  if (v === undefined) return null;
  if (typeof v !== "string" || v.length === 0) {
    throw new Error('policy: rule "' + ruleId + '": match ' + key + ' must be a non-empty string');
  }
  return v;
}


export function compilePolicy(source: string): CompiledPolicy {
  const doc = parseKdl(source);
  const rules: PolicyRule[] = [];
  const seen = new Set<string>();
  for (const node of doc) {
    if (node.name !== "rule") {
      throw new Error('policy: unexpected node "' + node.name + '" (only rule nodes are allowed)');
    }
    const id = node.args[0];
    if (typeof id !== "string" || id.length === 0) {
      throw new Error("policy: rule needs a string id argument");
    }
    if (seen.has(id)) {
      throw new Error('policy: duplicate rule id "' + id + '"');
    }
    seen.add(id);
    const pr = node.props.priority;
    if (pr !== undefined && typeof pr !== "number") {
      throw new Error('policy: rule "' + id + '": priority must be a number');
    }
    for (const k of Object.keys(node.props)) {
      if (k !== "priority") {
        throw new Error('policy: rule "' + id + '": unexpected property "' + k + '" (only priority)');
      }
    }
    const m = child(node, "match");
    if (m && Object.keys(m.props).some((k) => k !== "host" && k !== "path")) {
      throw new Error('policy: rule "' + id + '": match allows only host and path properties');
    }
    const host = m ? matchProp(id, "host", m.props.host) : null;
    const path = m ? matchProp(id, "path", m.props.path) : null;
    
    for (const c of node.children) {
      if (c.name !== "match" && c.name !== "types" && c.name !== "route" && c.name !== "reason") {
        throw new Error(
          'policy: rule "' + id + '": unexpected node "' + c.name + '" (allowed: match, types, route, reason)',
        );
      }
    }
    let types: Set<ResourceType> | null = null;
    const t = child(node, "types");
    if (t) {
      types = new Set();
      for (const a of t.args) {
        if (typeof a !== "string" || !KNOWN_TYPES.has(a)) {
          throw new Error('policy: rule "' + id + '": unknown resource type ' + JSON.stringify(a));
        }
        types.add(a as ResourceType);
      }
      if (types.size === 0) types = null;
    }
    const rv = child(node, "route")?.args[0];
    if (rv !== "rewrite" && rv !== "native" && rv !== "relay" && rv !== "wisp") {
      throw new Error('policy: rule "' + id + '": route must be "rewrite", "native", "relay" or "wisp"');
    }
    let reason: string | null = null;
    const rsn = child(node, "reason");
    if (rsn) {
      const v = rsn.args[0];
      if (typeof v !== "string" || v.length === 0) {
        throw new Error('policy: rule "' + id + '": reason must be a non-empty string');
      }
      reason = v;
    }
    rules.push({
      id,
      priority: typeof pr === "number" ? pr : 0,
      host: host ? host.toLowerCase() : null,
      path,
      types,
      reason,
      route: rv,
    });
  }
  return { rules };
}


function undotHost(h: string): string {
  return h.endsWith(".") ? h.slice(0, -1) : h;
}


export function policyMatch(p: CompiledPolicy, url: string, rtype: ResourceType): PolicyRule | null {
  let host: string;
  let path: string;
  try {
    const u = new URL(url);
    host = undotHost(u.hostname.toLowerCase());
    path = u.pathname;
  } catch {
    return null;
  }
  let best: PolicyRule | null = null;
  for (const r of p.rules) {
    if (r.host !== null) {
      const rh = undotHost(r.host); // #621: dotted spelling is the same host
      if (host !== rh && !host.endsWith("." + rh)) continue;
    }
    if (r.path !== null && !path.startsWith(r.path)) continue;
    if (r.types !== null && !r.types.has(rtype)) continue;
    if (best === null || r.priority >= best.priority) best = r;
  }
  return best;
}


export function behaviorMatch(p: CompiledPolicy, url: string, rtype: ResourceType): PolicyRule | null {
  const behaviors = p.rules.filter((r) => r.route === "native" || r.route === "rewrite");
  return behaviors.length === 0 ? null : policyMatch({ rules: behaviors }, url, rtype);
}


export function transportMatch(p: CompiledPolicy, url: string, rtype: ResourceType): PolicyRule | null {
  const transports = p.rules.filter((r) => r.route === "relay" || r.route === "wisp");
  return transports.length === 0 ? null : policyMatch({ rules: transports }, url, rtype);
}


let cached: Promise<CompiledPolicy> | null = null;
let doctorState: "not-loaded" | "loaded" | "missing" | "invalid" | "unavailable" = "not-loaded";
export function policyDoctorState(): typeof doctorState { return doctorState; }

export function loadPolicy(): Promise<CompiledPolicy> {
  if (!cached) {
    cached = (async () => {
      let parsing = false;
      try {
        const resp = await fetch("/policy.kdl", { cache: "no-cache" });
        
        if (resp.status >= 500) cached = null;
        if (!resp.ok) { doctorState = resp.status === 404 ? "missing" : "unavailable"; return { rules: [] }; }
        const body = await resp.text();
        parsing = true;
        const result = compilePolicy(body);
        doctorState = "loaded";
        return result;
      } catch (e) {
        doctorState = parsing ? "invalid" : "unavailable";
        cached = null;
        DIAG.emit({
          category: "TRANSPORT",
          cause: "proxy",
          severity: "warning",
          message: "policy.kdl rejected; default transit decisions stay active",
          technicalReason: e instanceof Error ? e.message : String(e),
        });
        return { rules: [] };
      }
    })();
  }
  return cached;
}

/** Tests only: drop the memoized policy. */
export function policyResetForTests(): void {
  cached = null;
  doctorState = "not-loaded";
}
