/* SiteConfig (Phase 3): per-site rules loaded from /siteconfig.kdl at
   engine origin. Every compat-suite failure becomes a rule here, never
   a hardcoded branch in the rewriter or SW.

   Grammar (KDL v2 subset, parser in kdl.ts):
     site "youtube.com" {
       inject "/hooks/yt.js"
       block "ad.doubleclick.net"
       plugins "strip-trackers"
       fingerprint "profile-data-or-node"
       location-origin "virtual"
       eval-shim "on"
     }

   Matching: longest host-suffix wins (youtube.com matches
   www.youtube.com and music.youtube.com, but a more specific key
   like music.youtube.com wins over youtube.com). */

import { engineBindingError, resolveProfile, type FingerprintProfile } from "./fingerprint";
import { parseKdl, type KdlNode } from "./kdl";
import { activeSeam } from "./seam";

export interface LocationPolicy { mode: "legacy" | "hybrid" | "off"; maxBytes: number }

export function locationPolicy(rule: SiteRule): LocationPolicy {
  return rule.locationRewrite ?? { mode: "legacy", maxBytes: 2 * 1024 * 1024 };
}

export interface SiteRule {
  locationRewrite?: LocationPolicy;
  /** #725: "virtual" makes the __zl origin members report the
      realm's true upstream origin (the #130 marker, fail-closed);
      "native" (the default) keeps today's engine-origin view. */
  locationOrigin?: "native" | "virtual";
  /** #726 run 20: "on" arms the runtime eval wrapper (the Proxy
      over the realm's eval, plus the TrustedScript seam) for
      this site; the default "off" keeps eval fully native.
      Armed today only for accounts.google.com; the run-17 wasm
      404 conviction is exonerated on the current pin (the renamer
      assets live on the content origin), and the spec-guaranteed
      direct-eval scope break stands as the accepted residual. */
  evalShim?: "on" | "off";
  /** #708 run 28 bisect: per-seam arm keys, all default "off". The
      legacy evalShim "on" arms every seam page-wide; the split keys
      arm one seam each so a page-UI-breaking seam can be left off
      while the bscframe-sentinel eval Proxy is re-armed:
      evalShimRenamer arms the renamer warmup (__zlRG publish),
      evalShimProxy arms the eval Proxy but only on documents where
      transform.ts derived the bscframe-sentinel mark (it hard-ANDs
      bscframeDoc), so it can never install in a page realm. */
  evalShimRenamer?: "on" | "off";
  evalShimProxy?: "on" | "off";
  /** #726/#708: "on" arms the AST direct-eval call-site wrap for
      this site: at the serve seam eval(a, ...rest) rewrites to
      eval(__zlRG(a), ...rest). The call stays a direct eval (local
      scope kept - the botguard VM requirement); the page's
      fail-closed __zlRG (the bootstrap stub, then the evalrw
      renamer) renames the program's location reads at runtime. The
      scope-breaking eval Proxy stays disarmed. Default "off" keeps
      every body byte-identical. */
  evalRewrite?: "on" | "off";
  /** #wave2 row 10: "virtual" makes the rewriter's import.meta.url
      literal carry the DESTINATION origin (same path/query/fragment)
      instead of the engine-origin virtual URL, for gated sites only.
      The default keeps the host-opaque #32/#144 engine-origin shape. */
  importMetaOrigin?: "virtual" | "native";
  /** #wave2 rows 11/12: "on" arms the page-side perf/stack seam
      (app/src/bootstrap/perfstack.ts): performance entry names and
      Error stack script URLs that carry engine routes are relabeled to
      virtual URLs in this realm. Default "off" keeps every name and
      frame native. */
  perfStack?: "on" | "off";
  /** #714 token-diff: "on" arms the escape-aware JS literal pass for
      this site: URL literals carrying JSON-style \\uXXXX escapes (the
      ds:5 CheckConnection handshake URL in Google's
      AF_initDataCallback jsdata) unescape before the URL probe and
      route like any literal. Default "off" keeps the escaped-verbatim
      bail, byte-identical for every other origin. */
  literalUnescape?: "on" | "off";
  /** #745: "off" keeps JS URL literals in the whole-token route
      form, string-identical with the html attribute route for the
      same destination, so page loaders that compare
      getAttribute('href') against a literal still match (x.com's
      boot loader injects its entry bundle only on that match).
      Default "on" keeps the #112/#732 split forms. */
  literalSplit?: "on" | "off";
  /** #812: "on" folds computed frame-key reads in this site's script
      bodies: window[IDENT] where IDENT is a string constant assigned
      'top' exactly once (never compound-assigned or destructured)
      provably reads the frame key, so it rewrites to window before
      the frame-buster pass (the castle SDK checks
      window.self === window['top'] through a computed constant;
      window.top is [LegacyUnforgeable], so no runtime patch can
      lie). Default "off" keeps bodies byte-identical. */
  antiframeComputed?: "on" | "off";
  /** #724: "off" skips the JS URL-literal pass entirely for this
      host's script bodies (both serve seams in request.ts): the
      specifier, frame-buster/globals passes and every runtime seam
      stay, but hardcoded DATA literals serve verbatim. Armed for
      sites whose own client-side integrity validator host-checks
      literal URLs (creepjs.org's partner dataset); the default "on"
      keeps the literal pass for every other origin. */
  literalRewrite?: "on" | "off";
  /** #714 gsign-b10 (ScramJet raw-identity parity): "on" hands the
      page REAL cross-frame objects - contentWindow returns the raw
      child window (its own postMessage slot patched for the
      virtual-targetOrigin rewrite) and window.parent stays native -
      and the vorigin relabel stops replacing ev.source with the
      minted child proxy. BotGuard's frame-graph identity checks
      (ev.source === contentWindow, parent/self chains, function
      identity through the frame) then run against native objects,
      which is the ScramJet final state their May 2026 botguard fix
      converged on (their 9763d2a removed the proxy-era hacks).
      Default "off" keeps the #132/#451 proxy-cache identity for
      every other origin. */
  rawFrame?: "on" | "off";
  /** Script paths (engine-origin) injected into <head> after the
      bootstrap, userscript-style. */
  inject?: string[];
  /** Hosts whose subresource tags are dropped at rewrite time. */
  block?: string[];
  /** Plugin names, resolved through the build-time static registry
      (app/src/plugins/registry.ts, #256). Unknown names fail safely
      with one bounded warning. */
  plugins?: string[];
  /** #80: per-site FingerprintProfile, siteconfig DATA (the same
      object zl:fingerprint accepts). Resolved by the SW into the
      document init script and the upstream UA/Accept-Language for
      this host's traffic; the global profile wins over it. */
  fingerprint?: unknown;
}

export type SiteRules = Record<string, SiteRule>;

let cached: Promise<SiteRules> | null = null;
let doctorState: "not-loaded" | "loaded" | "missing" | "invalid" | "unavailable" = "not-loaded";
export function siteconfigDoctorState(): typeof doctorState { return doctorState; }

/** Fetch (and memoize for the SW lifetime) the site rules. A missing or
    malformed file means "no rules": the engine must still work. */
export function siteRules(): Promise<SiteRules> {
  if (!cached) {
    cached = (async () => {
      let parsing = false;
      try {
        const resp = await fetch("/siteconfig.kdl", { cache: "no-cache" });
        /* #627: 5xx is transient - forget the memo so the next call
           retries; a 404 (no siteconfig file) stays memoized, matching
           the rules.kdl and policy.kdl loaders. */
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
          /* #wave2: keys the seam wasm's parser predates
             (import-meta-origin, perf-stack, antiframe-computed) are merged in from the TS
             parse, so a gated site's arm keys reach the SW serve path
             even when the wasm JSON omits them. One-time per SW
             lifetime; unknown-to-wasm keys only. */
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

/** KDL site nodes -> rules map (#265: host keys are normalized to
    lowercase at parse time - DNS names are case-insensitive, and
    ruleFor matches against the lowercased URL hostname, so a
    mixed-case key would silently never match). Empty/garbage hosts
    are skipped; a key that is not a bare hostname never matches the
    suffix rule and is dropped at parse rather than lingering. */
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
        /* #663: the cap must clear the duck.ai entry bundle (~2.45
           MiB) or the location pass size-caps on it. #696: default and
           ceiling 8 MiB -> 4 MiB (measured 8 MiB parse: ~850 ms plus a
           ~145 MiB retained wasm tank); the ceiling matches the wasm
           MAX_BYTES so a rule can never request a bound the clamp
           silently drops. Bodies 4-8 MiB still buffer to JS_BODY_CAP
           and run the literal passes. */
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

/** Host of a target URL, lowercase; null for unparseable input. */
function hostOf(target: string): string | null {
  try {
    return new URL(target).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** #621: a trailing dot is DNS-identical to the bare host (the URL
    standard preserves it), so a dotted request host must not bypass
    a rule; strip both sides at compare time. */
function undotHost(h: string): string {
  return h.endsWith(".") ? h.slice(0, -1) : h;
}

/** Longest host-suffix match for a target URL. Empty rule when none. */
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

/** #80: resolve a rule's per-site FingerprintProfile (siteconfig
    data, not code). Null for absent data, invalid data, or a profile
    bound away from the live engine; never throws - bad site data must
    not break requests. */
export function ruleProfile(rule: SiteRule, engine: string): FingerprintProfile | null {
  if (!rule.fingerprint) return null;
  try {
    const p = resolveProfile(rule.fingerprint);
    return engineBindingError(p, engine) ? null : p;
  } catch {
    return null;
  }
}

/** #80: a fingerprint child node as profile data: children and props
    become an object, a single arg is the value, several args an
    array, none is null (no data). resolveProfile validates the
    result; bad site data must never break requests. */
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

