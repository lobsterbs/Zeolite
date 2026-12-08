

import { engineBindingError, resolveProfile, type FingerprintProfile } from "./fingerprint";
import { parseKdl, type KdlNode } from "./kdl";
import { activeSeam } from "./seam";

export interface LocationPolicy { mode: "legacy" | "hybrid" | "off"; maxBytes: number }

export function locationPolicy(rule: SiteRule): LocationPolicy {
  return rule.locationRewrite ?? { mode: "legacy", maxBytes: 2 * 1024 * 1024 };
}

export interface SiteRule {
  locationRewrite?: LocationPolicy;
  
  locationOrigin?: "native" | "virtual";
  
  evalShim?: "on" | "off";
  
  evalShimRenamer?: "on" | "off";
  evalShimProxy?: "on" | "off";
  
  evalRewrite?: "on" | "off";
  
  importMetaOrigin?: "virtual" | "native";
  
  perfStack?: "on" | "off";
  
  literalUnescape?: "on" | "off";
  
  literalSplit?: "on" | "off";
  
  antiframeComputed?: "on" | "off";
  
  literalRewrite?: "on" | "off";
  
  rawFrame?: "on" | "off";
  
  inject?: string[];
  
  block?: string[];
  
  plugins?: string[];
  
  fingerprint?: unknown;
}

export type SiteRules = Record<string, SiteRule>;

let cached: Promise<SiteRules> | null = null;
let doctorState: "not-loaded" | "loaded" | "missing" | "invalid" | "unavailable" = "not-loaded";
export function siteconfigDoctorState(): typeof doctorState { return doctorState; }


export function siteRules(): Promise<SiteRules> {
  if (!cached) {
    cached = (async () => {
      let parsing = false;
      try {
        const resp = await fetch("/siteconfig.kdl", { cache: "no-cache" });
        
        if (resp.status >= 500) cached = null;
        if (!resp.ok) { doctorState = resp.status === 404 ? "missing" : "unavailable"; return {}; }
        const body = await resp.text();
        parsing = true;
        const w = activeSeam();
        let result: SiteRules;
        if (w) {
          const j = w.parseSiteconfigKdl(body);
          if (j === null) throw new Error("siteconfig kdl parse failed");
          result = JSON.parse(j) as SiteRules;
          
          const tsRules = rulesFromNodes(parseKdl(body));
          for (const k of Object.keys(tsRules)) {
            const t = tsRules[k];
            const r = (result[k] ??= {});
            if (r.importMetaOrigin === undefined && t.importMetaOrigin !== undefined) r.importMetaOrigin = t.importMetaOrigin;
            if (r.perfStack === undefined && t.perfStack !== undefined) r.perfStack = t.perfStack;
            if (r.literalRewrite === undefined && t.literalRewrite !== undefined) r.literalRewrite = t.literalRewrite;
            if (r.antiframeComputed === undefined && t.antiframeComputed !== undefined) r.antiframeComputed = t.antiframeComputed;
          }
        } else {
          result = rulesFromNodes(parseKdl(body));
        }
        doctorState = "loaded";
        return result;
      } catch {
        doctorState = parsing ? "invalid" : "unavailable";
        return {};
      }
    })();
  }
  return cached;
}


export function rulesFromNodes(nodes: KdlNode[]): SiteRules {
  const rules: SiteRules = {};
  for (const node of nodes) {
    const host = node.args[0];
    if (node.name !== "site" || typeof host !== "string" || host.length === 0) {
      continue;
    }
    const key = host.toLowerCase();
    if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(key)) continue;
    const rule: SiteRule = {};
    for (const child of node.children) {
      const strs = child.args.filter((a): a is string => typeof a === "string");
      if (child.name === "location-rewrite") {
        const mode = child.args[0];
        
        const maxBytes = child.props["max-bytes"] ?? (mode === "hybrid" ? 4 * 1024 * 1024 : 2 * 1024 * 1024);
        if ((mode === "legacy" || mode === "hybrid" || mode === "off") &&
            typeof maxBytes === "number" && Number.isInteger(maxBytes) && maxBytes > 0 && maxBytes <= 4 * 1024 * 1024)
          rule.locationRewrite = { mode, maxBytes };
      }
      else if (child.name === "location-origin") {
        const mode = child.args[0];
        if (mode === "native" || mode === "virtual") rule.locationOrigin = mode;
      }
      else if (child.name === "eval-shim") {
        const mode = child.args[0];
        if (mode === "on" || mode === "off") rule.evalShim = mode;
      }
      else if (child.name === "eval-shim-renamer") {
        const mode = child.args[0];
        if (mode === "on" || mode === "off") rule.evalShimRenamer = mode;
      }
      else if (child.name === "eval-shim-proxy") {
        const mode = child.args[0];
        if (mode === "on" || mode === "off") rule.evalShimProxy = mode;
      }
      else if (child.name === "eval-rewrite") {
        const mode = child.args[0];
        if (mode === "on" || mode === "off") rule.evalRewrite = mode;
      }
      else if (child.name === "import-meta-origin") {

        const mode = child.args[0];
        if (mode === "virtual" || mode === "native") rule.importMetaOrigin = mode;
      }
      else if (child.name === "perf-stack") {

        const mode = child.args[0];
        if (mode === "on" || mode === "off") rule.perfStack = mode;
      }
      else if (child.name === "js-literal-unescape") {
        const mode = child.args[0];
        if (mode === "on" || mode === "off") rule.literalUnescape = mode;
      }
      else if (child.name === "js-literal-split") {
        const mode = child.args[0];
        if (mode === "on" || mode === "off") rule.literalSplit = mode;
      }
      else if (child.name === "antiframe-computed") {
        const mode = child.args[0];
        if (mode === "on" || mode === "off") rule.antiframeComputed = mode;
      }
      else if (child.name === "literal-rewrite") {
        const mode = child.args[0];
        if (mode === "on" || mode === "off") rule.literalRewrite = mode;
      }
      else if (child.name === "raw-frame-identity") {
        const mode = child.args[0];
        if (mode === "on" || mode === "off") rule.rawFrame = mode;
      }
      else if (child.name === "inject") rule.inject = strs;
      else if (child.name === "block") rule.block = strs;
      else if (child.name === "plugins") rule.plugins = strs;
      else if (child.name === "fingerprint") {
        const v = kdlNodeValue(child);
        if (v !== null) rule.fingerprint = v;
      }
    }
    rules[key] = rule;
  }
  return rules;
}


function hostOf(target: string): string | null {
  try {
    return new URL(target).hostname.toLowerCase();
  } catch {
    return null;
  }
}


function undotHost(h: string): string {
  return h.endsWith(".") ? h.slice(0, -1) : h;
}


export function ruleFor(rules: SiteRules, target: string): SiteRule {
  const hostRaw = hostOf(target);
  if (!hostRaw) return {};
  const host = undotHost(hostRaw); // #621: dotted spelling is the same host
  let best: string | null = null;
  for (const key of Object.keys(rules)) {
    const k = undotHost(key.toLowerCase());
    if (host === k || host.endsWith("." + k)) {
      if (best === null || k.length > best.length) best = k;
    }
  }
  return best ? rules[best] : {};
}


export function ruleProfile(rule: SiteRule, engine: string): FingerprintProfile | null {
  if (!rule.fingerprint) return null;
  try {
    const p = resolveProfile(rule.fingerprint);
    return engineBindingError(p, engine) ? null : p;
  } catch {
    return null;
  }
}


function kdlNodeValue(node: KdlNode): unknown {
  const keys = Object.keys(node.props);
  if (node.children.length > 0 || keys.length > 0) {
    const obj: Record<string, unknown> = { ...node.props };
    for (const child of node.children) obj[child.name] = kdlNodeValue(child);
    return obj;
  }
  if (node.args.length === 1) return node.args[0] ?? null;
  return node.args.length > 0 ? node.args : null;
}

