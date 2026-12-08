


import { encodeDest, isEnginePath, setScheme } from "./codec";

/** True for specifiers the pass must not touch. */
function passthrough(abs: URL, engineOrigin: string): boolean {
  if (abs.origin === engineOrigin) return true; // engine-local
  if (abs.protocol !== "http:" && abs.protocol !== "https:") return true; // opaque
  return false;
}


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


function routeAbs(prefix: string, engineOrigin: string, abs: URL, verbatim: string): string {
  if (passthrough(abs, engineOrigin)) return verbatim;
  if (isEnginePath(abs.pathname)) return verbatim; // already a route: decode peels
  setScheme(prefix);
  return encodeDest(abs.href);
}

/* ---- #124: parity-aware scanner ------------------------------------ */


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


function regexAllowed(lastSig: number, lastWord: string): boolean {
  return KEYWORDS.includes(lastWord) || REGEX_SIG.has(lastSig);
}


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
