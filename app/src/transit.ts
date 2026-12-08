/* NativeTransit transport layer (Alpha).
   Truthful transport-mode classification for every intercepted request,
   plus the fallback decision record the diagnostics contract requires.

   Engine reality this names: every non-document resource already
   travels natively (the SW transports the original destination over
   wisp with no rewriting); documents and stylesheets still require the
   rewriter, because parser-inserted URLs must be routed to same-origin
   engine paths before any script runs. NativeTransit is the first
   case, RewriteFallback the second, and every fallback carries a
   machine-readable reason. This module classifies and records only:
   no second network stack, no second cookie store.

   #94: the model is ONE explainable, discriminated decision per
   request - NativeTransit | RewriteFallback | Blocked, each carrying
   a machine-readable reason. The request engine constructs the
   blocked decisions at its deny gates (rules, intercept handlers,
   extension webRequest) and reads reasonOf() for telemetry; nothing
   downstream re-derives classification. Redirects are deliberately
   NOT a mode: a redirect is an upstream-execution fact surfaced
   through the hop chain (netLog finalDest), never a change in
   whether a resource needs rewriting. The passthrough classes
   (opaque schemes, engine assets, the wisp endpoint, host-app
   cross-origin traffic) are the browser's own requests the engine
   never transports, so they are not transit decisions either. */

export type TransportMode = "NativeTransit" | "RewriteFallback" | "Blocked";

export type FallbackReason =
  | "DOCUMENT_REWRITE_REQUIRED"
  | "CSS_URL_REWRITE_REQUIRED"
  | "JS_LITERAL_REWRITE_REQUIRED"
  | "XML_DOCUMENT_REWRITE_REQUIRED"
  | "UNSUPPORTED_PROTOCOL"
  | "POLICY_REWRITE";

/* #94: the reason taxonomy. A native decision explains itself too
   (the unremarkable default), and a blocked request carries the gate
   that denied it, so every decision is explainable without
   re-reading the call site. */
/* #138: a policy rule with route "native" demoted the JS literal
   pass for a proven host; the decision explains itself like a
   fallback does, so the compat matrix can track the share.
   CDN_CGI_NATIVE is the same explainable demotion for Cloudflare's
   challenge namespace: those bytes serve verbatim. */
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

/* #94: one authoritative, explainable decision per request. The
   discriminated union keeps each mode's reason type honest: a
   fallback always carries a FallbackReason, a block a BlockReason,
   a native transport the default's own reason. */
export type TransitDecision =
  | { mode: "NativeTransit"; reason: NativeReason; ruleId?: string }
  | { mode: "RewriteFallback"; reason: FallbackReason; ruleId?: string }
  | { mode: "Blocked"; reason: BlockReason };

/** The telemetry view of a decision's reason: fallbacks and blocks
    explain themselves; native is the unremarkable default and stays
    silent (every netLog row would otherwise read the same). */
export function reasonOf(dec: TransitDecision): string | undefined {
  /* #138: the unremarkable default stays silent; a policy-native
     decision explains itself so telemetry keeps the share honest. */
  return dec.mode === "NativeTransit" && dec.reason === "NON_DOCUMENT_RESOURCE" ? undefined : dec.reason;
}

/** Request destinations that load a document, one list for the
    pre-fetch decision and the post-response refinement (issue E:
    embed, fencedframe and xslt used to fall through to
    NativeTransit). */
export const DOC_DESTS: ReadonlySet<string> = new Set([
  "document",
  "iframe",
  "object",
  "frame",
  "embed",
  "fencedframe",
  "xslt",
]);

/** Rewritable-body classification, ONE copy for the SW's rewrite
    branches and the post-response refinement (they used to be two
    includes() checks that could drift; issue C). XHTML documents are
    HTML to the rewriter. */
export function docKind(contentType: string): "html" | "css" | "none" {
  const ct = contentType.toLowerCase();
  if (ct.includes("text/html") || ct.includes("application/xhtml+xml")) return "html";
  if (ct.includes("text/css")) return "css";
  return "none";
}

/** JS body classification, ONE copy for the SW's isJs and the
    post-response refinement: the SW serve-time-transforms these
    bodies (import specifiers, URL-literal pass), so the transit
    decision must know what the rewriter actually touches. */
export function jsBody(contentType: string): boolean {
  const ct = contentType.toLowerCase();
  return ct.includes("javascript") || ct.includes("ecmascript");
}

/** A classic <script src> response runs as script whatever its MIME,
    unless the type is image/audio/video/csv (Fetch "script-like"
    MIME check) or nosniff blocks it. Misconfigured hosts serve JS as
    text/plain, application/octet-stream or with no type at all, and
    the page still runs it, so the body must get the same transform.
    Only dest "script": a plain fetch of text/plain is data. */
export function scriptBody(contentType: string, dest: string): boolean {
  if (jsBody(contentType)) return true;
  if (dest.toLowerCase() !== "script") return false;
  const essence = contentType.split(";")[0].trim().toLowerCase();
  return essence === "" || essence === "text/plain" || essence === "application/octet-stream" || essence === "binary/octet-stream" || essence === "application/unknown";
}

/* #94: the destinations whose JS bodies the engine serve-time
    transforms (specifiers, URL literals, worker prelude). ONE copy:
    the request engine's transform branch and cache-store skip used
    to re-derive this set inline (two `destination === "script" ||
    destination === ""` checks that could drift from the refinement
    below). Worker destinations are intercepted by the engine's own
    worker branches before the page-script branch, so sharing the
    set there is order-safe. */
export const JS_TRANSFORM_DESTS: ReadonlySet<string> = new Set([
  "script",
  "",
  "worker",
  "sharedworker",
]);

/** #824: destinations whose responses the engine rewrites at serve
    time, decided pre-fetch from the request destination alone (the
    content-type is not known yet): documents, stylesheets, and
    script/worker bodies. fetch/XHR (dest "") is deliberately NOT in
    this set: its rewrite is content-conditional (the serve-time isJs
    gate) and JSON APIs dominate that destination, so asking identity
    there would trade real relay bandwidth for a rare inflate. */
export function rewriteRequiredDest(dest: string): boolean {
  const d = dest.toLowerCase();
  return DOC_DESTS.has(d) || d === "style" || d === "script" || d === "worker" || d === "sharedworker";
}

/** Content-type-less responses to a document destination: sniff the
    head the way the browser's MIME sniffing would, because the
    browser sniffs html for such navigations and an unrewritten
    document would leak absolute links past the engine (issue C).
    ponytail: latin1 + the sniffing table's tag list over the first
    512 bytes, not the full algorithm (BOM sniffing lives in
    headers.resolveCharset). */
export function sniffsAsHtml(head: Uint8Array): boolean {
  let s = "";
  for (let i = 0; i < head.length && i < 512; i++) s += String.fromCharCode(head[i]);
  return /<!doctype\s+html|<!--|<\/?(?:html|head|body|script|iframe|table|h[1-6]|title|meta)\b/i.test(s);
}

/* Cloudflare's /cdn-cgi/ edge namespace (challenge-platform scripts,
   flow API answers, Turnstile assets) on any host behind Cloudflare.
   The managed challenge verifies those bytes end to end, so no
   serve-time transformation may touch them: a URL-literal pass over
   the orchestration script or a document bootstrap injected into an
   HTML-typed flow answer corrupts the challenge protocol and the
   site dies on its challenge UI for every visitor. The engine serves
   cdn-cgi bodies verbatim (ScramJet parity: the server-side engine
   never transforms subresource bodies and Cloudflare sites work
   through it). Classification only - it never solves or bypasses a
   challenge; detection stays the only challenge posture. */
export function isCdnCgiUrl(target: string): boolean {
  try {
    const u = new URL(target);
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    return u.pathname.startsWith("/cdn-cgi/");
  } catch {
    return false;
  }
}

/* Cloudflare flags managed-challenge documents with a
   cf-mitigated: challenge response header. The interstitial is
   byte-hostile to tampering: its nonce CSP blocks injected
   scripts and any rewrite corrupts the inline _cf_chl_opt data,
   so the widget dies on its own "unable to connect".
   Challenge-flagged documents serve verbatim, exactly like the
   cdn-cgi resources. Live evidence: claude.ai login interstitial,
   2026-10-24. Detection only - no bypass, no solve, ever. */
export function isChallengeMitigated(h: { get(name: string): string | null }): boolean {
  /* #694: cf-mitigated alone is origin-controlled - any proxied site can
     flag its own HTML and ride the verbatim serve past the #171 bootstrap
     isolation. The Cloudflare edge stamps cf-ray on every response it
     serves, and a genuine managed challenge is always an edge response, so
     the verbatim trust now requires both. A flagged doc without cf-ray
     falls back to the rewrite path (full bootstrap isolation): the
     fail-safe direction for a spoof. */
  return (
    (h.get("cf-mitigated") ?? "").trim().toLowerCase() === "challenge" &&
    (h.get("cf-ray") ?? "").trim() !== ""
  );
}

/* #685 follow-up (CF_CHALLENGE_ZONE_RELABEL). Live evidence 2026-11-19,
   zeolite-server 3.4.2 @2c1799b: on rumble.com, 4chan.org, fandom.com and
   dash.cloudflare.com/login the cf-mitigated interstitial served verbatim
   on the opaque /j/ realm and chl_page/v1 loaded 200 in full, but the
   Turnstile widget never mounted - zero challenges.cloudflare.com
   requests, empty captchaTrace, page ends on "Unable to connect to the
   website". Deobfuscating the orchestrate (chl_page/v1) shows the single
   gate: lc() compares location.hostname with _cf_chl_opt.cZone (copied
   from the inline `cZone: '<site host>'` bootstrap) and on mismatch
   renders "Unable to connect to the website" and returns before rkb()
   ever loads https://challenges.cloudflare.com/turnstile/v0/.../api.js.
   On the /j/ realm location.hostname is the engine host, so the site-host
   cZone can never match. Control: direct https://rumble.com/ in the same
   HeadlessChrome/159 UA mounts the widget (api.js + turnstile iframe),
   so the UA is not the cause. Relabeling ONLY the inline cZone literal to
   `location.hostname` lets the gate pass (verified live via an init-script
   shim: with cZone = location.hostname the widget mounted through the
   engine and a cf_clearance landed in the jar). Every other byte stays
   verbatim; the challenge is never solved or bypassed - the widget still
   runs and must still be satisfied. */
export const CHALLENGE_ZONE_PATCH_CAP = 1024 * 1024;

export function relabelChallengeZone(html: string): string {
  return html
    .replace(/\b(cZone\s*:\s*)'[^']*'/g, "$1location.hostname")
    .replace(/\b(cZone\s*:\s*)"[^"]*"/g, "$1location.hostname");
}

/* #809 (CHALLENGE_ZONE_LABEL): the #685 relabel points cZone at
   location.hostname so the orchestrator's hostname gate passes on
   the /j/ realm, but the interstitial heading and the tab title
   render cZone, so the wall reads "Performing security verification"
   for the engine host instead of the challenged site (live:
   claude.ai, pin 301). Display-only repair, spliced with the #694
   firewall prelude: a MutationObserver rewrites text nodes whose
   exact trimmed text is location.hostname back to the challenged
   host, so the wall names the site again. Exact-match only, ES5, no
   challenge logic touched - the widget still runs and must still be
   satisfied. */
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

/* #694: the verbatim serve skips the per-site bootstrap (#171 scoping),
   so a challenge-flagged doc's inline scripts would otherwise read the
   engine origin's own storage raw: the jar (indexedDB zl-extensions), the
   route keys (zl-route) and the zeolite-* caches. The cf-ray trust gate
   above keeps header-only spoofs off this path entirely; a hostile origin
   that still reaches it (nothing stops an origin from faking every header)
   meets this prelude: it shadows the document realm's indexedDB and caches
   so the engine's own zl- and zeolite- prefixed names are denied and hidden from every
   IDBFactory/CacheStorage method before the doc's own scripts run (upstream
   CSP is stripped by header surgery, so the splice executes). A genuine
   Cloudflare challenge never touches those names. Child/worker realm
   escapes are the #695 class lanes and stay out of scope here. */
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

/* End offset of the first <name ...> open tag, or -1. The tag name has a
   boundary (so <header> is not <head>), and the close is one indexOf:
   `<head[^>]*>` rescanned to the end of the body from every "<head" with
   no ">" after it, quadratic on a hostile upstream body (400 KB took
   11 s per pass, and the verbatim gate is origin-spoofable). If the first
   candidate has no ">" after it, no later one has either. */
function openTagEnd(html: string, name: string): number {
  const m = new RegExp("<" + name + "(?=[\\s/>])", "i").exec(html);
  if (!m) return -1;
  const gt = html.indexOf(">", m.index);
  return gt < 0 ? -1 : gt + 1;
}

/* Spliced into every verbatim challenge serve; the tag prefers the head
   open tag so the firewall runs before the doc's own scripts. #809: a
   challenged host splices the display-only zone label right after the
   firewall, so the wall heading names the site, not the engine host. */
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

/** Pre-fetch decision from the destination URL and the request
    destination. */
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

/** Post-response refinement: HTML document loads and CSS bodies use
    the rewrite path. HTML fetched as application data must retain its
    original bytes (#414). dest is the request
    destination (issue C): an XML document (SVG/XML navigation) is
    recorded as a required-but-unsupported rewrite instead of silently
    counted as native - the rewriter speaks HTML, not XML, so the body
    still serves native and the honest reason is the only telemetry. */
export function refineWithContent(
  dec: TransitDecision,
  contentType: string,
  dest = "",
): TransitDecision {
  /* #94: refinement only demotes a native decision to a fallback;
     decided requests (fallback, blocked) pass through untouched. */
  if (dec.mode !== "NativeTransit") return dec;
  const kind = docKind(contentType);
  if (kind === "html" && DOC_DESTS.has(dest.toLowerCase())) {
    return { mode: "RewriteFallback", reason: "DOCUMENT_REWRITE_REQUIRED" };
  }
  if (kind === "css") {
    return { mode: "RewriteFallback", reason: "CSS_URL_REWRITE_REQUIRED" };
  }
  /* JS bodies on the destinations the SW serve-time-transforms
     (script, destination "" fetch/XHR/eval, module and classic
     workers) are rewritten: specifiers folded, URL literals routed,
     worker prelude prepended. The decision used to say NativeTransit
     for bodies the rewriter actually touched. */
  const d = dest.toLowerCase();
  if (scriptBody(contentType, d) && JS_TRANSFORM_DESTS.has(d)) {
    return { mode: "RewriteFallback", reason: "JS_LITERAL_REWRITE_REQUIRED" };
  }
  const ct = contentType.toLowerCase();
  const docDest = DOC_DESTS.has(dest.toLowerCase());
  if (docDest && ct.includes("xml")) {
    return { mode: "RewriteFallback", reason: "XML_DOCUMENT_REWRITE_REQUIRED" };
  }
  /* No content type at all on a document destination: the browser
     sniffs html for such navigations, so the SW sniffs the body bytes
     itself (sniffsAsHtml) and records the rewrite requirement. */
  if (docDest && ct === "") {
    return { mode: "RewriteFallback", reason: "DOCUMENT_REWRITE_REQUIRED" };
  }
  return dec;
}

/** #487 phase 1: one response behavior planner for both cache and live
    paths. This is deliberately conservative: MIME and request destination
    decide required passes; only an explicit KDL native rule can demote
    the page-script literal pass, and byte-sensitive CDN-CGI resources
    preserve their pre-existing unconditional pass-through exception.

    "light" is reserved for the independently verified AST/specifier
    selection phase; no heuristic currently selects it. The strategy
    describes the rewrite requirement, not the relay/Wisp wire route. */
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

/** Structural subset of the behavior-only KDL rule, with transport
    routes excluded at the call site via behaviorMatch(). */
export interface BehaviorOverride {
  id: string;
  route: string;
}

/** One response planner, called after MIME is known; the resulting
    decision is the sole authority for network log, body-transform gates
    and the fallback ring in both fresh and cached response paths. */
export function planResponseTransit(
  initial: TransitDecision,
  contentType: string,
  dest: string,
  target: string,
  override: BehaviorOverride | null = null,
  respHeaders?: { get(name: string): string | null },
): AdaptiveTransitPlan {
  /* #808: reqDest reports fetch/XHR as "empty" (the sec-fetch-dest
     header spelling) while the serve-time transform gate reads the
     spec-raw "" from request.destination. Plan against the raw
     spelling so the JS classification and the policy demotion below
     see the same destination the transform gate sees. */
  const destKey = dest.toLowerCase() === "empty" ? "" : dest;
  let decision = refineWithContent(initial, contentType, destKey);
  let evidence: AdaptiveEvidence = initial.mode === "RewriteFallback" && initial.reason === "POLICY_REWRITE"
    ? "manual-policy"
    : DOC_DESTS.has(destKey.toLowerCase()) ? "request-destination"
    : decision.mode === "RewriteFallback" ? "response-content-type"
    : "default";

  /* Do not use the generic policy demotion for documents, styles,
     workers, or other required transforms. Keep the existing exact
     script-destination eligibility contract. */
  if (
    decision.mode === "RewriteFallback" &&
    decision.reason === "JS_LITERAL_REWRITE_REQUIRED" &&
    override?.route === "native" &&
    (destKey === "script" || destKey === "")
  ) {
    decision = { mode: "NativeTransit", reason: "POLICY_NATIVE", ruleId: override.id };
    evidence = "manual-policy";
  }

  /* The exception must win over rewrite policy and even document
     classification, as before: tampering with Cloudflare's signed
     challenge bodies breaks those pages. Never turn a Blocked request
     into a transportable one. */
  if (decision.mode === "RewriteFallback" && isCdnCgiUrl(target)) {
    decision = { mode: "NativeTransit", reason: "CDN_CGI_NATIVE" };
    evidence = "challenge-namespace";
  }

  /* cf-mitigated: challenge response header flags Cloudflare's managed
     interstitial document. Same byte-hostile class as the /cdn-cgi/
     namespace above (the nonce CSP and inline _cf_chl_opt data corrupt
     under any rewrite, and the widget then dies on its own "unable to
     connect"), so a challenge-flagged response serves verbatim. This
     emits the CF_CHALLENGE_VERBATIM reason the NativeReason taxonomy
     reserved for exactly this class. Detection only - the challenge is
     never solved or bypassed. Never turns a Blocked request transportable. */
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

/* ponytail: bounded fallback ring (64); per-request work only happens
   on fallback, native successes stay counter-only. */

/* Counters are module state: a SW restart resets them. The epoch is a
   per-worker-evaluation stamp (same trick as the netLog generation),
   so a consumer can detect a reset instead of trusting counters that
   silently restarted (issue E). */
const epoch = Date.now();

const FALLBACK_LIMIT = 64;
let nativeCount = 0;
let fallbackCount = 0;
let relayCount = 0;
let wispCount = 0;
const fallbacks: FallbackEvent[] = [];

/** Record one COMPLETED request's final transport decision (blocked
    or errored requests record nothing here; their netLog rows carry
    the outcome). A fallback decision is expected-path network data,
    not a load failure: it lands in the counters + fallback ring that
    zl:getNetLog serves, never in the diag failure channel (issue #1
    finding 5: hosts surfaced successful CSS fallbacks as resfail
    entries while the CSS visibly loaded). Genuine rewrite failures
    emit their own REWRITE diag events at the rewrite site; the
    decision itself is not a failure. */
export function transitRecord(traceId: string, url: string, dec: TransitDecision): void {
  if (dec.mode === "NativeTransit") {
    nativeCount++;
    return;
  }
  /* #94: a blocked request never completed, so it is not transit
     telemetry (issue E: its netLog row carries the verdict).
     Defensive: the engine returns before transitRecord on block
     exits. */
  if (dec.mode === "Blocked") return;
  fallbackCount++;
  fallbacks.push({ ts: Date.now(), url, reason: dec.reason, traceId, ruleId: dec.ruleId });
  if (fallbacks.length > FALLBACK_LIMIT) fallbacks.shift();
}

/** #137: one completed embedder-relayed fetch (policy route "relay").
    Counter-only like native: the traceDecision at the transport choke
    point carries the rule id. */
export function relayRecord(): void {
  relayCount++;
}

/** #168: one completed fetch that rode the engine's own wisp transport
    through the announced public endpoint (policy route "wisp").
    Counter-only like relay. */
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

/** #487 phase 2: the ACTUAL serve-time transformation class for a JS
    body, proven by comparing each pass output against its input (the
    rewriter is its own oracle). A proven-unchanged body still serves
    through the same pipeline (bytes identical) and is NEVER
    reclassified native: a textual no-diff is not site-level proof
    until the other seams (eval, new Function, generated URLs, workers)
    are accounted for. literalSkipped means the pass could not run
    (origin-pinning skip #449 or a wasm load failure), so no proof is
    claimed. The outcome feeds the netLog annotation, the phase-3
    evidence and the phase-4 corroboration. */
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
