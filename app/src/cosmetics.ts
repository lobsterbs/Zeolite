

import { getDomain } from "tldts";
import type { FiltersEngine } from "@ghostery/adblocker";
import { DIAG } from "./diag";
import {
  allowlistedHostFor,
  isRulesEnabled,
  siteOverrideFor,
  type CompiledRules,
} from "./rules";
import { ghosteryEngine, requestType, wasmAdblockEngine } from "./ghostery";
import type { WasmAdblockLike } from "./adblockwasm";


export const COSMETIC_STYLE_CAP = 64 * 1024;


export interface ScriptletInvocation {
  name: string;
  args: string[];
}


const SCRIPTLET_ALLOWLIST: ReadonlySet<string> = new Set([
  "set-constant",
  "abort-on-property-read",
  "abort-on-property-write",
  "noop",
]);
const SCRIPTLET_ARG_MAX = 4;
const SCRIPTLET_ARG_LEN = 256;


export function parseScriptlet(text: unknown): ScriptletInvocation | null {
  if (typeof text !== "string" || !text) return null;
  const parts = text.split(",").map((p) => p.trim());
  let name = parts.shift() ?? "";
  if (name.endsWith(".js")) name = name.slice(0, -3);
  if (!SCRIPTLET_ALLOWLIST.has(name)) return null;
  const args = parts.slice(0, SCRIPTLET_ARG_MAX).map((a) => a.slice(0, SCRIPTLET_ARG_LEN));
  return { name, args };
}

export interface CosmeticOutcome {
  
  styles: string;
  
  applied: number;
  
  skipped: number;
  
  unsupported: number;
  
  scriptlets: ScriptletInvocation[];
  truncated: boolean;
}


export interface CosmeticEngineLike {
  getCosmeticsFilters(opts: {
    url: string;
    hostname: string;
    domain: string | null | undefined;
    ancestors?: { domain: string; hostname: string }[];
    classes?: string[];
    hrefs?: string[];
    ids?: string[];
    getBaseRules?: boolean;
    getInjectionRules?: boolean;
    getExtendedRules?: boolean;
    getRulesFromDOM?: boolean;
    getRulesFromHostname?: boolean;
    callerContext?: unknown;
  }): { active?: boolean; styles?: string; scripts?: string[]; extended?: unknown[] };
  
  on?(event: string, cb: (match: any, ctx: any) => void): void;
  unsubscribe?(event: string, cb: (match: any, ctx: any) => void): void;
}

interface CosmeticFilterLike {
  isScriptInject: () => boolean;
  isExtended: () => boolean;
  getId: () => number;
  
  getSelector?: () => string;
}

interface CosmeticMatch {
  filter?: CosmeticFilterLike;
  exception?: unknown;
}

interface CosmeticMatchContext {
  url?: string;
  
  filterType?: string | number;
}


export async function computeCosmeticStyles(
  eng: CosmeticEngineLike,
  docUrl: string,
): Promise<CosmeticOutcome | null> {
  let u: URL;
  try {
    u = new URL(docUrl);
  } catch {
    return null;
  }
  const hostname = u.hostname.toLowerCase();
  if (!hostname) return null;
  
  const domain = getDomain(hostname) ?? "";
  const appliedIds = new Set<number>();
  const skippedIds = new Set<number>();
  const unsupportedIds = new Set<number>();
  const scriptletMap = new Map<number, ScriptletInvocation>();
  const cb = (m: CosmeticMatch, ctx: CosmeticMatchContext): void => {
    
    if (ctx?.filterType !== 2 || ctx?.url !== docUrl) return;
    if (m.exception !== undefined && m.exception !== null) {
      if (m.filter) skippedIds.add(m.filter.getId());
      return;
    }
    const f = m.filter;
    if (!f) return;
    
    if (f.isScriptInject?.()) {
      const inv = parseScriptlet(f.getSelector?.());
      if (inv) scriptletMap.set(f.getId(), inv);
      else unsupportedIds.add(f.getId());
    } else if (f.isExtended?.()) {
      unsupportedIds.add(f.getId());
    } else {
      appliedIds.add(f.getId());
    }
  };
  eng.on?.("filter-matched", cb);
  let out: { active?: boolean; styles?: string; scripts?: string[]; extended?: unknown[] };
  try {
    out = eng.getCosmeticsFilters({
      url: docUrl,
      hostname,
      domain,
      getBaseRules: true,
      getInjectionRules: true,
      getExtendedRules: true,
      
      getRulesFromDOM: false,
      getRulesFromHostname: true,
      callerContext: "zl-cosmetics",
    });
    
    await Promise.resolve();
  } finally {
    eng.unsubscribe?.("filter-matched", cb);
  }
  if (out.active === false) return null;
  let styles = typeof out.styles === "string" ? out.styles : "";
  let truncated = false;
  if (styles.length > COSMETIC_STYLE_CAP) {
    styles = styles.slice(0, COSMETIC_STYLE_CAP);
    truncated = true;
  }
  return {
    styles,
    applied: appliedIds.size,
    skipped: skippedIds.size,
    unsupported: unsupportedIds.size,
    scriptlets: [...scriptletMap.values()],
    truncated,
  };
}


export function cosmeticStyleTag(styles: string): string {
  if (!styles.trim()) return "";
  const safe = styles.replace(/<\/(style)/gi, "<\\/$1");
  return `<style data-zl-cosmetic>${safe}</style>`;
}


let runtimeSource: Promise<string | null> | null = null;
function loadCosmeticRuntime(): Promise<string | null> {
  
  runtimeSource ??= Promise.resolve()
    .then(() => fetch(new URL("cosmetics-runtime.js", self.location.href)))
    .then((r) => (r.ok ? r.text() : null))
    .catch(() => null);
  return runtimeSource;
}


export async function cosmeticRuntimeTag(scriptlets: ScriptletInvocation[]): Promise<string> {
  const src = await loadCosmeticRuntime();
  if (src === null) return "";
  if (src.toLowerCase().includes("</" + "script")) return "";
  const BS = String.fromCharCode(92);
  const payload = JSON.stringify({ s: scriptlets }).split("<").join(BS + "u003c");
  return "<script data-zl-cosmetic-run>" + src + ";__zlCosmeticRun(" + payload + ");</script>";
}


export function wasmCosmeticOutcome(
  wasm: WasmAdblockLike,
  docUrl: string,
): CosmeticOutcome | null {
  let dec: { active?: boolean; style?: string; unsupported?: number };
  try {
    dec = JSON.parse(wasm.cosmetic(docUrl));
  } catch {
    return null;
  }
  if (dec.active !== true) return null;
  let styles = typeof dec.style === "string" ? dec.style : "";
  let truncated = false;
  if (styles.length > COSMETIC_STYLE_CAP) {
    styles = styles.slice(0, COSMETIC_STYLE_CAP);
    truncated = true;
  }
  
  const applied = styles.split("{display:none!important}").length - 1;
  return {
    styles,
    applied,
    skipped: 0,
    unsupported: dec.unsupported ?? 0,
    
    scriptlets: [],
    truncated,
  };
}


export async function ghosteryCosmeticsForDocument(
  engineRules: CompiledRules,
  docUrl: string,
  destination: string,
  traceId?: string,
): Promise<string> {
  if (!isRulesEnabled()) return "";
  /* Challenge-provider allowlists take precedence over cosmetics. */
  if (allowlistedHostFor(engineRules, docUrl, "document") !== null) return "";
  if (siteOverrideFor(docUrl)?.adblock === false) return "";
  const wasm = wasmAdblockEngine();
  let outcome: CosmeticOutcome | null;
  if (wasm) {
    outcome = wasmCosmeticOutcome(wasm, docUrl);
  } else {
    const eng = ghosteryEngine();
    if (!eng) {
      
      return cosmeticRuntimeTag([]);
    }
    outcome = await computeCosmeticStyles(eng, docUrl);
  }
  if (!outcome) {
    
    return cosmeticRuntimeTag([]);
  }
  
  if (outcome.applied > 0 || outcome.skipped > 0 || outcome.unsupported > 0 || outcome.truncated) {
    const rtype = requestType("document", destination);
    DIAG.emit({
      traceId,
      requestId: traceId,
      category: "REWRITE",
      cause: "rewrite",
      severity: "info",
      stage: "REWRITE_STARTED",
      message:
        (wasm ? "adblock wasm" : "ghostery") + " cosmetic styles for " + rtype + ": " +
        outcome.applied + (wasm ? " applied, " : " applied (+base stylesheet), ") +
        outcome.skipped + " skipped by exception, " +
        outcome.unsupported + " unsupported, " +
        outcome.scriptlets.length + " allowlisted scriptlets" +
        (wasm ? " (wasm arm refuses scriptlets), " : ", ") +
        outcome.styles.length + " bytes" +
        (outcome.truncated ? ", truncated at " + COSMETIC_STYLE_CAP + " bytes" : ""),
      url: docUrl,
    });
  }
  const styleTag = cosmeticStyleTag(outcome.styles);
  const runtimeTag = await cosmeticRuntimeTag(outcome.scriptlets);
  return styleTag + runtimeTag;
}
