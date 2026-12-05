/* Module-worker import specifier routing (Phase 13, 2.3 Selenide).

   Classic workers get importScripts routing in the prelude. Module
   workers cannot be patched that way: static import specifiers are
   resolved before the prelude (or any module code) runs, and import()
   is host syntax, not a patchable global. The service worker therefore
   rewrites import/export-from specifiers in the module worker body at
   serve time:

   - absolute http(s) specifiers become engine routes (otherwise they
     escape the engine as cross-origin requests that fail),
   - relative specifiers become engine routes too (they would resolve
     against the engine route and be recovered via the request
     referrer, but routing them here keeps every specifier one hop and
     consistent with the classic-worker story),
   - bare specifiers (node-style package names) pass through: without
     a resolver there is nothing honest to map them to (same
     documented limit as pages). #554: the serve seams may pass a
     page-import-map resolver; a hit routes the mapped target, a
     miss keeps the bare specifier verbatim (the native failure),
   - opaque (data:/blob:), engine-local and already-encoded engine
     routes pass through untouched (the decode-side unwrap peels any
     stale binding).

   #124: the matcher used to be one regex over the raw text, and its
   pattern could fire inside an ordinary string: "No matches from "
   .concat(w," payloads") - the regex paired the first string's
   closing quote with the next string's opening quote, swallowed the
   code between them as a "specifier" and replaced it with an engine
   route, which broke the whole script's parse (Twitch player-core
   ChunkLoadError). The matcher is now a quote-parity-aware scanner
   with the same context rules as the wasm literal pass (strings with
   escapes, line/block comments, the regex/division heuristic);
   specifiers are rewritten only in code context.

   Honest limits, all missed-rewrite (never corruption): template
   literals scan with ${ } substitution awareness (#134: an opaque
   first-backtick scan inverted parity on nested templates and a
   phantom line comment then swallowed play2048's entry chunk), but
   their substitution EXPRESSIONS are never rewritten and a regex
   literal inside a substitution is not discriminated;
   from/import as property names (x.from = "...") are left alone;
   the regex/division discrimination is heuristic (same
   keyword/preceding-byte rule as the wasm scanner, tuned so false
   positives copy verbatim and false negatives only miss rewrites that
   the runtime bootstrap and decode-side referrer recovery still
   handle). */


import { encodeDest, isEnginePath, setScheme } from "./codec";

/** True for specifiers the pass must not touch. */
function passthrough(abs: URL, engineOrigin: string): boolean {
  if (abs.origin === engineOrigin) return true; // engine-local
  if (abs.protocol !== "http:" && abs.protocol !== "https:") return true; // opaque
  return false;
}

/** Route one module specifier into an engine route, or return it
    unchanged. Exported for tests. #554: the optional bare resolver
    (the served page's recorded import map) routes bare specifiers;
    without it, or on a miss, they stay verbatim. */
export function routeModuleSpecifier(
  prefix: string,
  workerUrl: string,
  engineOrigin: string,
  spec: string,
  bare?: (spec: string) => string | null,
): string {
  /* Bare specifier: no scheme, not root- or dot-relative. */
  if (!/^[a-z][a-z0-9+.-]*:/i.test(spec) && !spec.startsWith("/") && !spec.startsWith(".")) {
    const mapped = bare?.(spec);
    if (!mapped) return spec;
    try {
      return routeAbs(prefix, engineOrigin, new URL(mapped), mapped);
    } catch {
      return spec;
    }
  }
  let abs: URL;
  try {
    abs = new URL(spec, workerUrl);
  } catch {
    return spec;
  }
  return routeAbs(prefix, engineOrigin, abs, spec);
}

/** Shared tail of the specifier pipeline: opaque, engine-local and
    already-encoded specifiers stay verbatim (the decode-side unwrap
    peels any stale binding); everything else routes in the LIVE
    prefix - this pass runs in the SW realm, where a zl:config
    rotation may have changed the shape, and resetting to the default
    prefix here would flip every later encode (issue #20). */
function routeAbs(prefix: string, engineOrigin: string, abs: URL, verbatim: string): string {
  if (passthrough(abs, engineOrigin)) return verbatim;
  if (isEnginePath(abs.pathname)) return verbatim; // already a route: decode peels
  setScheme(prefix);
  return encodeDest(abs.href);
}

/* ---- #124: parity-aware scanner ------------------------------------ */

/* Keywords after which a '/' opens a regex literal, and the operator/
   punct bytes that allow one: the same discrimination the wasm
   literal pass uses (crates/rewriter/src/js/literals.rs). A false
   positive copies a span verbatim (missed rewrite); a false negative
   can corrupt parity, so the bias matches the wasm pass. */
const KEYWORDS = [
  "return",
  "typeof",
  "instanceof",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "case",
  "do",
  "else",
  "throw",
  "yield",
];
const REGEX_SIG = new Set(
  ["(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "^", "<", ">", "~"].map(
    (c) => c.charCodeAt(0),
  ),
);
const WS = new Set([" ", "\t", "\n", "\r", "\v", "\f"]);

function isIdStart(c: number): boolean {
  return c === 95 /* _ */ || c === 36 /* $ */ || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}
function isIdPart(c: number): boolean {
  return isIdStart(c) || (c >= 48 && c <= 57);
}

/** Closing quote of the normal string opened at `from` (exclusive
    start), or -1: EOF or a newline inside the literal (malformed JS).
    Templates do NOT come here: a ${ } substitution may hold nested
    quotes and templates, so they scan in findTemplateEnd. */
function findStringEnd(src: string, from: number, quote: number): number {
  for (let i = from; i < src.length; i++) {
    const c = src.charCodeAt(i);
    if (c === 92 /* \\ */) {
      i++;
      continue;
    }
    if (c === quote) return i;
    if (c === 10 || c === 13) return -1;
  }
  return -1;
}

/** Closing backtick of the template opened before `from`, or -1.
    #134: this pass used to scan a template as opaque text to the
    FIRST backtick, so a nested template inside a ${ } substitution
    closed the outer template early and inverted backtick parity for
    the rest of the file. On play2048's entry chunk the inverted scan
    then read the "//" of "https://docs.google.com/..." as a line
    comment that swallowed 100KB of code - including the lazy-chunk
    import() specifier the page needed, which resolved against the
    engine route and MIME-failed. Substitutions now scan as
    expressions so nested quotes and templates keep the parity
    honest; the pass still never rewrites inside a substitution. */
/* Template-in-substitution nesting cap: every level recurses, so a
   hostile "`${`${..." chain would overflow the stack and fail the
   whole worker load. Past the cap the template reads as unterminated
   (the rest of the body ships verbatim). Same cap as the Rust lexer. */
const MAX_TEMPLATE_NEST = 32;

function findTemplateEnd(src: string, from: number, nest = 0): number {
  if (nest > MAX_TEMPLATE_NEST) return -1;
  const n = src.length;
  let i = from;
  while (i < n) {
    const c = src.charCodeAt(i);
    if (c === 92 /* \\ */) {
      i += 2;
      continue;
    }
    if (c === 96 /* ` */) return i;
    if (c === 36 /* $ */ && i + 1 < n && src.charCodeAt(i + 1) === 123 /* { */) {
      const j = findTemplateExprEnd(src, i + 2, nest);
      if (j === -1) return -1;
      i = j + 1;
      continue;
    }
    i++;
  }
  return -1;
}

/** Closing '}' of the ${ } substitution opened before `from`, or -1.
    Tracks brace depth; skips nested strings (with escapes), line and
    block comments, and nested templates (recursively). Honest limit:
    a regex literal inside a substitution is not discriminated, so
    braces or quotes inside one can mis-scan - a missed rewrite at
    worst, never corruption. */
function findTemplateExprEnd(src: string, from: number, nest: number): number {
  const n = src.length;
  let depth = 1;
  let i = from;
  while (i < n) {
    const c = src.charCodeAt(i);
    if (c === 92 /* \\ */) {
      i += 2;
      continue;
    }
    if (c === 34 /* " */ || c === 39 /* ' */) {
      const e = findStringEnd(src, i + 1, c);
      if (e === -1) return -1;
      i = e + 1;
      continue;
    }
    if (c === 96 /* ` */) {
      const e = findTemplateEnd(src, i + 1, nest + 1);
      if (e === -1) return -1;
      i = e + 1;
      continue;
    }
    if (c === 47 /* / */ && i + 1 < n) {
      const d = src.charCodeAt(i + 1);
      if (d === 47 /* / */) {
        const nl = src.indexOf("\n", i);
        if (nl === -1) return -1;
        i = nl + 1;
        continue;
      }
      if (d === 42 /* * */) {
        const e = src.indexOf("*/", i + 2);
        if (e === -1) return -1;
        i = e + 2;
        continue;
      }
    }
    if (c === 123 /* { */) depth++;
    else if (c === 125 /* } */) {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

/** Closing '/' of a regex body starting after the opener, or -1 when a
    line break or EOF arrives first (division, not a regex). */
function findRegexEnd(src: string, from: number): number {
  let inClass = false;
  for (let i = from; i < src.length; i++) {
    const c = src.charCodeAt(i);
    if (c === 92 /* \\ */) {
      i++;
      continue;
    }
    if (c === 91 /* [ */) inClass = true;
    else if (c === 93 /* ] */) inClass = false;
    else if ((c === 10 || c === 13) && !inClass) return -1;
    else if (c === 47 /* / */ && !inClass) return i;
  }
  return -1;
}

/** Can a '/' at the current position start a regex literal? Mirrors
    the wasm pass's last-significant-byte + keyword rule. */
function regexAllowed(lastSig: number, lastWord: string): boolean {
  return KEYWORDS.includes(lastWord) || REGEX_SIG.has(lastSig);
}

/** Position of the specifier's opening quote after a from/import
    keyword in code context, or -1. import may be followed by "(";
    whitespace (including newlines) may sit between. */
function peekSpecifierQuote(src: string, after: number, kw: string): number {
  let k = after;
  while (k < src.length && WS.has(src[k])) k++;
  if (kw === "import" && src.charCodeAt(k) === 40 /* ( */) {
    k++;
    while (k < src.length && WS.has(src[k])) k++;
  }
  const c = k < src.length ? src.charCodeAt(k) : 0;
  return c === 34 /* " */ || c === 39 /* ' */ ? k : -1;
}

/** Rewrite every import/export specifier in a module worker body.
    Pure: same input, same output. Parity-aware: string, comment,
    regex and template bodies are skipped verbatim, so a head keyword
    inside a string can never bridge two literals. */
export function rewriteModuleWorkerImports(
  prefix: string,
  workerUrl: string,
  engineOrigin: string,
  src: string,
  bare?: (spec: string) => string | null,
): string {
  if (!src.includes("import") && !src.includes("from")) return src;
  const n = src.length;
  let out = "";
  let i = 0;
  let lastSig = 59; /* ';' - a regex may open a script */
  let lastWord = "";
  let wMember = false;
  /* One flag per open paren: true for the head of if/while/for/with,
     whose ')' ends a statement header, so a '/' after it is a regex. */
  const parens: boolean[] = [];
  while (i < n) {
    const c = src.charCodeAt(i);
    if (c === 47 /* / */) {
      const next = i + 1 < n ? src.charCodeAt(i + 1) : 0;
      if (next === 47 /* / */) {
        const nl = src.indexOf("\n", i);
        if (nl === -1) {
          out += src.slice(i);
          break;
        }
        out += src.slice(i, nl);
        i = nl;
        continue;
      }
      if (next === 42 /* * */) {
        const end = src.indexOf("*/", i + 2);
        if (end === -1) {
          out += src.slice(i);
          break;
        }
        out += src.slice(i, end + 2);
        i = end + 2;
        continue;
      }
      if (regexAllowed(lastSig, lastWord)) {
        const end = findRegexEnd(src, i + 1);
        if (end !== -1) {
          out += src.slice(i, end + 1);
          i = end + 1;
          lastSig = 120; /* 'x' - a regex literal is a value */
          lastWord = "";
          continue;
        }
        /* No closing '/' before a line break: not a regex. The probed
           bytes were only looked at; fall through as division. */
      }
      out += src[i];
      i++;
      lastSig = c;
      lastWord = "";
      continue;
    }
    if (c === 96) {
      const end = findTemplateEnd(src, i + 1);
      if (end !== -1) {
        out += src.slice(i, end + 1);
        i = end + 1;
        lastSig = 120; /* a template literal is a value */
        lastWord = "";
        continue;
      }
      /* Unterminated template: the remainder is the template's text;
         nothing after it can be rewritten. */
      out += src.slice(i);
      break;
    }
    if (c === 34 || c === 39) {
      const end = findStringEnd(src, i + 1, c);
      if (end !== -1) {
        out += src.slice(i, end + 1);
        i = end + 1;
        lastSig = 120; /* a string literal is a value */
        lastWord = "";
        continue;
      }
      /* Unterminated normal quote: treat the opener as a plain byte
         (the wasm scanner's recover) so one malformed literal cannot
         poison the rest of the file. */
      out += src[i];
      i++;
      lastSig = c;
      lastWord = "";
      continue;
    }
    if (isIdStart(c)) {
      let j = i + 1;
      while (j < n && isIdPart(src.charCodeAt(j))) j++;
      const run = src.slice(i, j);
      /* Property access (x.from, x.import) is not an import head. */
      if ((run === "from" || run === "import") && lastSig !== 46 /* . */) {
        const q = peekSpecifierQuote(src, j, run);
        if (q !== -1) {
          const end = findStringEnd(src, q + 1, src.charCodeAt(q));
          if (end !== -1) {
            const spec = src.slice(q + 1, end);
            const routed = routeModuleSpecifier(prefix, workerUrl, engineOrigin, spec, bare);
            if (routed !== spec) {
              out += src.slice(i, q) + src[q] + routed + src[q];
              i = end + 1;
              lastSig = 120;
              lastWord = "";
              continue;
            }
          }
        }
      }
      out += run;
      wMember = lastSig === 46;
      lastSig = 120; /* an identifier is a value */
      lastWord = run.length <= 12 ? run : "";
      i = j;
      continue;
    }
    out += src[i];
    i++;
    if (!WS.has(src[i - 1])) {
      if (c === 40 /* ( */) {
        parens.push(!wMember && ["if", "while", "for", "with"].includes(lastWord));
      }
      lastSig = c === 41 /* ) */ && parens.pop() ? 59 : c;
      lastWord = "";
      wMember = false;
    }
  }
  return out;
}
