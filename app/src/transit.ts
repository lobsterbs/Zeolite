

export type TransportMode = "NativeTransit" | "RewriteFallback" | "Blocked";

export type FallbackReason =
  | "DOCUMENT_REWRITE_REQUIRED"
  | "CSS_URL_REWRITE_REQUIRED"
  | "JS_LITERAL_REWRITE_REQUIRED"
  | "XML_DOCUMENT_REWRITE_REQUIRED"
  | "UNSUPPORTED_PROTOCOL"
  | "POLICY_REWRITE";



export type NativeReason = "NON_DOCUMENT_RESOURCE" | "POLICY_NATIVE" | "CDN_CGI_NATIVE" | "CF_CHALLENGE_VERBATIM";
export type BlockReason = "BLOCKED_RULES" | "BLOCKED_INTERCEPT" | "BLOCKED_WEBREQUEST" | "BLOCKED_CSP"
  | "BLOCKED_DNR";
export type TransitReason = FallbackReason | NativeReason | BlockReason;

export interface OriginContext {
  scheme: string;
  host: string;
  port: number | null;
}

export function originOf(url: string): OriginContext | null {
  try {
    const u = new URL(url);
    return {
      scheme: u.protocol.replace(":", ""),
      host: u.hostname,
      port: u.port ? Number(u.port) : null,
    };
  } catch {
    return null;
  }
}


export type TransitDecision =
  | { mode: "NativeTransit"; reason: NativeReason; ruleId?: string }
  | { mode: "RewriteFallback"; reason: FallbackReason; ruleId?: string }
  | { mode: "Blocked"; reason: BlockReason };


export function reasonOf(dec: TransitDecision): string | undefined {
  
  return dec.mode === "NativeTransit" && dec.reason === "NON_DOCUMENT_RESOURCE" ? undefined : dec.reason;
}


export const DOC_DESTS: ReadonlySet<string> = new Set([
  "document",
  "iframe",
  "object",
  "frame",
  "embed",
  "fencedframe",
  "xslt",
]);


export function docKind(contentType: string): "html" | "css" | "none" {
  const ct = contentType.toLowerCase();
  if (ct.includes("text/html") || ct.includes("application/xhtml+xml")) return "html";
  if (ct.includes("text/css")) return "css";
  return "none";
}


export function jsBody(contentType: string): boolean {
  const ct = contentType.toLowerCase();
  return ct.includes("javascript") || ct.includes("ecmascript");
}


export function scriptBody(contentType: string, dest: string): boolean {
  if (jsBody(contentType)) return true;
  if (dest.toLowerCase() !== "script") return false;
  const essence = contentType.split(";")[0].trim().toLowerCase();
  return essence === "" || essence === "text/plain" || essence === "application/octet-stream" || essence === "binary/octet-stream" || essence === "application/unknown";
}


export const JS_TRANSFORM_DESTS: ReadonlySet<string> = new Set([
  "script",
  "",
  "worker",
  "sharedworker",
]);


export function rewriteRequiredDest(dest: string): boolean {
  const d = dest.toLowerCase();
  return DOC_DESTS.has(d) || d === "style" || d === "script" || d === "worker" || d === "sharedworker";
}


export function sniffsAsHtml(head: Uint8Array): boolean {
  let s = "";
  for (let i = 0; i < head.length && i < 512; i++) s += String.fromCharCode(head[i]);
  return /<!doctype\s+html|<!--|<\/?(?:html|head|body|script|iframe|table|h[1-6]|title|meta)\b/i.test(s);
}


export function isCdnCgiUrl(target: string): boolean {
  try {
    const u = new URL(target);
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    return u.pathname.startsWith("/cdn-cgi/");
  } catch {
    return false;
  }
}


export function isChallengeMitigated(h: { get(name: string): string | null }): boolean {
  
  return (
    (h.get("cf-mitigated") ?? "").trim().toLowerCase() === "challenge" &&
    (h.get("cf-ray") ?? "").trim() !== ""
  );
}


export const CHALLENGE_ZONE_PATCH_CAP = 1024 * 1024;

export function relabelChallengeZone(html: string): string {
  return html
    .replace(/\b(cZone\s*:\s*)'[^']*'/g, "$1location.hostname")
    .replace(/\b(cZone\s*:\s*)"[^"]*"/g, "$1location.hostname");
}


export function challengeZoneLabelScript(zoneHost: string): string {
  return [
    "(function(){",
    "var h=" + JSON.stringify(zoneHost) + ";",
    "function fix(n){",
    "if(n.nodeType!==3){return;}",
    "var t=n.nodeValue.replace(/^\\s+|\\s+$/g,\"\");",
    "if(t===location.hostname){n.nodeValue=h;}",
    "}",
    "function walk(r){",
    "var w=document.createTreeWalker(r,NodeFilter.SHOW_TEXT,null,false);",
    "while(w.nextNode()){fix(w.currentNode);}",
    "}",
    "try{walk(document);}catch(e){}",
    "if(window.MutationObserver){",
    "var o=new MutationObserver(function(ms){",
    "for(var i=0;i<ms.length;i++){",
    "var m=ms[i];",
    "if(m.type===\"characterData\"){fix(m.target);continue;}",
    "for(var j=0;j<m.addedNodes.length;j++){",
    "var n=m.addedNodes[j];",
    "if(n.nodeType===3){fix(n);}",
    "else if(n.nodeType===1){try{walk(n);}catch(e){}}",
    "}",
    "}",
    "});",
    "o.observe(document.documentElement||document,{childList:true,subtree:true,characterData:true});",
    "}",
    "})();",
  ].join("");
}


export const CHALLENGE_FIREWALL_SCRIPT = [
  "(function(){",
  "var RE=/^(?:zl|zeolite)-/;",
  "function own(n){return typeof n===\"string\"&&RE.test(n);}",
  "function rejp(){return Promise.reject(new Error(\"blocked\"));}",
  "try{",
  "var I=window.indexedDB;",
  "if(I){",
  "var F={",
  "open:function(n){if(own(n))throw new Error(\"blocked\");return I.open.apply(I,arguments);},",
  "deleteDatabase:function(n){if(own(n))throw new Error(\"blocked\");return I.deleteDatabase.apply(I,arguments);},",
  "databases:I.databases?function(){return I.databases().then(function(ds){return (ds||[]).filter(function(d){return !own(d&&d.name);});});}:undefined,",
  "cmp:function(a,b){return I.cmp(a,b);},",
  "};",
  "Object.defineProperty(window,\"indexedDB\",{value:F,configurable:true});",
  "}",
  "}catch(e){}",
  "try{",
  "var C=window.caches;",
  "if(C){",
  "var W={",
  "open:function(n){return own(n)?rejp():C.open.apply(C,arguments);},",
  "has:function(n){return own(n)?Promise.resolve(false):C.has.apply(C,arguments);},",
  "delete:function(n){return own(n)?Promise.resolve(false):C.delete.apply(C,arguments);},",
  "keys:function(){return C.keys().then(function(ks){return ks.filter(function(n){return !own(n);});});},",
  "match:function(r,o){return (o&&own(o.cacheName))?Promise.resolve(undefined):C.match.apply(C,arguments);},",
  "};",
  "Object.defineProperty(window,\"caches\",{value:W,configurable:true});",
  "}",
  "}catch(e){}",
  "})();",
].join("");


function openTagEnd(html: string, name: string): number {
  const m = new RegExp("<" + name + "(?=[\\s/>])", "i").exec(html);
  if (!m) return -1;
  const gt = html.indexOf(">", m.index);
  return gt < 0 ? -1 : gt + 1;
}


export function spliceChallengeFirewall(html: string, zoneHost?: string): string {
  const tag =
    "<script>" + CHALLENGE_FIREWALL_SCRIPT + "</script>" +
    (zoneHost ? "<script>" + challengeZoneLabelScript(zoneHost) + "</script>" : "");
  for (const name of ["head", "html"]) {
    const end = openTagEnd(html, name);
    if (end >= 0) return html.slice(0, end) + tag + html.slice(end);
  }
  const dt = html.match(/^\s*<!doctype[^>]*>/i);
  return dt ? dt[0] + tag + html.slice(dt[0].length) : tag + html;
}


export function decideTransport(target: string, dest: string): TransitDecision {
  const o = originOf(target);
  if (!o || (o.scheme !== "http" && o.scheme !== "https")) {
    return { mode: "RewriteFallback", reason: "UNSUPPORTED_PROTOCOL" };
  }
  if (DOC_DESTS.has(dest.toLowerCase())) {
    return { mode: "RewriteFallback", reason: "DOCUMENT_REWRITE_REQUIRED" };
  }
  return { mode: "NativeTransit", reason: "NON_DOCUMENT_RESOURCE" };
}


export function refineWithContent(
  dec: TransitDecision,
  contentType: string,
  dest = "",
): TransitDecision {
  
  if (dec.mode !== "NativeTransit") return dec;
  const kind = docKind(contentType);
  if (kind === "html" && DOC_DESTS.has(dest.toLowerCase())) {
    return { mode: "RewriteFallback", reason: "DOCUMENT_REWRITE_REQUIRED" };
  }
  if (kind === "css") {
    return { mode: "RewriteFallback", reason: "CSS_URL_REWRITE_REQUIRED" };
  }
  
  const d = dest.toLowerCase();
  if (scriptBody(contentType, d) && JS_TRANSFORM_DESTS.has(d)) {
    return { mode: "RewriteFallback", reason: "JS_LITERAL_REWRITE_REQUIRED" };
  }
  const ct = contentType.toLowerCase();
  const docDest = DOC_DESTS.has(dest.toLowerCase());
  if (docDest && ct.includes("xml")) {
    return { mode: "RewriteFallback", reason: "XML_DOCUMENT_REWRITE_REQUIRED" };
  }
  
  if (docDest && ct === "") {
    return { mode: "RewriteFallback", reason: "DOCUMENT_REWRITE_REQUIRED" };
  }
  return dec;
}


export type RewriteStrategy = "native" | "light" | "full" | "required" | "blocked";
export type AdaptiveEvidence =
  | "default"
  | "request-destination"
  | "response-content-type"
  | "manual-policy"
  | "challenge-namespace";

export interface AdaptiveTransitPlan {
  decision: TransitDecision;
  strategy: RewriteStrategy;
  evidence: AdaptiveEvidence;
}


export interface BehaviorOverride {
  id: string;
  route: string;
}


export function planResponseTransit(
  initial: TransitDecision,
  contentType: string,
  dest: string,
  target: string,
  override: BehaviorOverride | null = null,
  respHeaders?: { get(name: string): string | null },
): AdaptiveTransitPlan {
  
  const destKey = dest.toLowerCase() === "empty" ? "" : dest;
  let decision = refineWithContent(initial, contentType, destKey);
  let evidence: AdaptiveEvidence = initial.mode === "RewriteFallback" && initial.reason === "POLICY_REWRITE"
    ? "manual-policy"
    : DOC_DESTS.has(destKey.toLowerCase()) ? "request-destination"
    : decision.mode === "RewriteFallback" ? "response-content-type"
    : "default";

  
  if (
    decision.mode === "RewriteFallback" &&
    decision.reason === "JS_LITERAL_REWRITE_REQUIRED" &&
    override?.route === "native" &&
    (destKey === "script" || destKey === "")
  ) {
    decision = { mode: "NativeTransit", reason: "POLICY_NATIVE", ruleId: override.id };
    evidence = "manual-policy";
  }

  
  if (decision.mode === "RewriteFallback" && isCdnCgiUrl(target)) {
    decision = { mode: "NativeTransit", reason: "CDN_CGI_NATIVE" };
    evidence = "challenge-namespace";
  }

  
  if (decision.mode === "RewriteFallback" && respHeaders && isChallengeMitigated(respHeaders)) {
    decision = { mode: "NativeTransit", reason: "CF_CHALLENGE_VERBATIM" };
    evidence = "challenge-namespace";
  }

  const strategy: RewriteStrategy =
    decision.mode === "Blocked" ? "blocked"
    : decision.mode === "NativeTransit" ? "native"
    : decision.reason === "JS_LITERAL_REWRITE_REQUIRED" || decision.reason === "POLICY_REWRITE"
      ? "full"
      : "required";

  return { decision, strategy, evidence };
}

export interface FallbackEvent {
  ts: number;
  url: string;
  reason: FallbackReason;
  ruleId?: string;
  traceId?: string;
}




const epoch = Date.now();

const FALLBACK_LIMIT = 64;
let nativeCount = 0;
let fallbackCount = 0;
let relayCount = 0;
let wispCount = 0;
const fallbacks: FallbackEvent[] = [];


export function transitRecord(traceId: string, url: string, dec: TransitDecision): void {
  if (dec.mode === "NativeTransit") {
    nativeCount++;
    return;
  }
  
  if (dec.mode === "Blocked") return;
  fallbackCount++;
  fallbacks.push({ ts: Date.now(), url, reason: dec.reason, traceId, ruleId: dec.ruleId });
  if (fallbacks.length > FALLBACK_LIMIT) fallbacks.shift();
}


export function relayRecord(): void {
  relayCount++;
}


export function wispRecord(): void {
  wispCount++;
}

/** Counters + recent fallbacks for zl:getNetLog consumers. */
export function transitStats(): {
  native: number;
  fallback: number;
  relay: number;
  wisp: number;
  fallbacks: FallbackEvent[];
  epoch: number;
} {
  return { native: nativeCount, fallback: fallbackCount, relay: relayCount, wisp: wispCount, fallbacks: [...fallbacks], epoch };
}

/** Tests only: reset counters and ring. */
export function transitResetForTests(): void {
  nativeCount = 0;
  fallbackCount = 0;
  relayCount = 0;
  wispCount = 0;
  fallbacks.length = 0;
}


export interface JsServeOutcome {
  specifierChanged: boolean;
  literalChanged: boolean;
  literalSkipped: boolean;
  provenUnchanged: boolean;
}

export function planJsServeOutcome(
  raw: string,
  afterSpecifiers: string,
  afterLiterals: string | null,
): JsServeOutcome {
  const specifierChanged = afterSpecifiers !== raw;
  const literalSkipped = afterLiterals === null;
  const literalChanged = !literalSkipped && afterLiterals !== afterSpecifiers;
  return {
    specifierChanged,
    literalChanged,
    literalSkipped,
    provenUnchanged: !specifierChanged && !literalChanged && !literalSkipped,
  };
}
