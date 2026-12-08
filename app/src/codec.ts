

const B64URL =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";


let prefix = "/j/";


const SCHEME_PREFIX_RE = /^\/[A-Za-z0-9_-]{1,32}\/$/;
const RESERVED_SCHEME_SEGMENTS = new Set([
  "__zl_nav__",
  "__zl_navh__",
  "zl-ext",
  "zl-cs",
  "zlsw-register",
]);


export function validSchemePrefix(p: unknown): p is string {
  if (typeof p !== "string" || !SCHEME_PREFIX_RE.test(p)) return false;
  const seg = p.slice(1, -1);
  
  if (seg.startsWith("__zl") || RESERVED_SCHEME_SEGMENTS.has(seg)) return false;
  return true;
}


export function setScheme(p: string): boolean {
  if (!validSchemePrefix(p)) return false;
  prefix = p;
  return true;
}

export function currentPrefix(): string {
  return prefix;
}


export function isEnginePath(path: string): boolean {
  return path === prefix || path.startsWith(prefix);
}

export function b64uEncode(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    const n = (b0 << 16) | ((b1 ?? 0) << 8) | (b2 ?? 0);
    out += B64URL[(n >> 18) & 63];
    out += B64URL[(n >> 12) & 63];
    if (i + 1 < bytes.length) out += B64URL[(n >> 6) & 63];
    if (i + 2 < bytes.length) out += B64URL[n & 63];
  }
  return out;
}

export function b64uDecode(s: string): Uint8Array | null {
  
  if (s.length % 4 === 1) return null;
  const out: number[] = [];
  let buf = 0;
  let bits = 0;
  for (const c of s) {
    const v = B64URL.indexOf(c);
    if (v < 0) return null;
    buf = (buf << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buf >> bits) & 0xff);
    }
  }
  
  // exactly one valid encoding.
  if (bits > 0 && (buf & ((1 << bits) - 1)) !== 0) return null;
  return new Uint8Array(out);
}

export function b64uDecodeText(t: string): string | null {
  const b = b64uDecode(t);
  if (!b) return null;
  try { return DEC_STRICT.decode(b); } catch { return null; }
}


function b64uDecodeLenient(s: string): Uint8Array | null {
  const out: number[] = [];
  let buf = 0;
  let bits = 0;
  for (const c of s) {
    const v = B64URL.indexOf(c);
    if (v < 0) return null;
    buf = (buf << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buf >> bits) & 0xff);
    }
  }
  return new Uint8Array(out);
}

const ENC = new TextEncoder();
const DEC_STRICT = new TextDecoder("utf-8", { fatal: true });

/* ---- keyed opaque routes (issue #55) ------------------------------- */


let routeKey: Uint8Array | null = null;


let routeKeys: Uint8Array[] = [];


export function setRouteKey(b64: string | null): void {
  const bytes = b64 === null ? null : b64uDecode(b64);
  routeKey = bytes && bytes.length === 16 ? bytes : null;
  routeKeys = routeKey ? [routeKey] : [];
}


export function setRouteKeys(b64s: string[]): void {
  const keys = b64s
    .map((b) => b64uDecode(b))
    .filter((k): k is Uint8Array => !!k && k.length === 16);
  routeKeys = keys;
  routeKey = keys[0] ?? null;
}


export function routeCodec(): "keyed" | "legacy" {
  return routeKey ? "keyed" : "legacy";
}

const M64 = (1n << 64n) - 1n;
function rotl64(v: bigint, n: number): bigint {
  return ((v << BigInt(n)) | (v >> BigInt(64 - n))) & M64;
}
function le64(b: Uint8Array, i: number): bigint {
  let v = 0n;
  for (let j = 7; j >= 0; j--) v = (v << 8n) | BigInt(b[i + j]);
  return v;
}
function u64le(v: bigint): Uint8Array {
  const out = new Uint8Array(8);
  for (let j = 0; j < 8; j++) out[j] = Number((v >> BigInt(8 * j)) & 0xffn);
  return out;
}
function u32le(n: number): Uint8Array {
  return new Uint8Array([n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff]);
}
function concatBytes(...arrs: Uint8Array[]): Uint8Array {
  const len = arrs.reduce((a, b) => a + b.length, 0);
  const out = new Uint8Array(len);
  let o = 0;
  for (const a of arrs) {
    out.set(a, o);
    o += a.length;
  }
  return out;
}


function sipround(v: bigint[]): void {
  v[0] = (v[0] + v[1]) & M64;
  v[1] = rotl64(v[1], 13);
  v[1] ^= v[0];
  v[0] = rotl64(v[0], 32);
  v[2] = (v[2] + v[3]) & M64;
  v[3] = rotl64(v[3], 16);
  v[3] ^= v[2];
  v[0] = (v[0] + v[3]) & M64;
  v[3] = rotl64(v[3], 21);
  v[3] ^= v[0];
  v[2] = (v[2] + v[1]) & M64;
  v[1] = rotl64(v[1], 17);
  v[1] ^= v[2];
  v[2] = rotl64(v[2], 32);
}


function siphash24(key: Uint8Array, msg: Uint8Array): bigint {
  const k0 = le64(key, 0);
  const k1 = le64(key, 8);
  const v = [
    k0 ^ 0x736f6d6570736575n,
    k1 ^ 0x646f72616e646f6dn,
    k0 ^ 0x6c7967656e657261n,
    k1 ^ 0x7465646279746573n,
  ];
  let i = 0;
  for (; i + 8 <= msg.length; i += 8) {
    const m = le64(msg, i);
    v[3] ^= m;
    sipround(v);
    sipround(v);
    v[0] ^= m;
  }
  
  let last = BigInt(msg.length & 0xff) << 56n;
  for (let j = 0; i + j < msg.length; j++) last |= BigInt(msg[i + j]) << BigInt(8 * j);
  v[3] ^= last;
  sipround(v);
  sipround(v);
  v[0] ^= last;
  v[2] ^= 0xffn;
  sipround(v);
  sipround(v);
  sipround(v);
  sipround(v);
  return (v[0] ^ v[1] ^ v[2] ^ v[3]) & M64;
}


function keystreamBlock(key: Uint8Array, iv: Uint8Array, j: number): Uint8Array {
  return u64le(siphash24(key, concatBytes(iv, u32le(j), new Uint8Array([3]))));
}


function destMac(key: Uint8Array, dest: Uint8Array, dom: number): Uint8Array {
  return u64le(siphash24(key, concatBytes(dest, new Uint8Array([dom]))));
}


function macEquals(key: Uint8Array, data: Uint8Array, iv: Uint8Array): boolean {
  const mac = concatBytes(destMac(key, data, 1), destMac(key, data, 2));
  let diff = 0;
  for (let i = 0; i < 16; i++) diff |= mac[i] ^ iv[i];
  return diff === 0;
}


function keyedToken(key: Uint8Array, dest: string): Uint8Array {
  const d = ENC.encode(dest);
  const iv = concatBytes(destMac(key, d, 1), destMac(key, d, 2));
  const out = new Uint8Array(d.length + 17);
  out[0] = 1;
  out.set(iv, 1);
  for (let i = 0; i < d.length; i++) out[17 + i] = d[i] ^ keystreamBlock(key, iv, i >> 3)[i & 7];
  return out;
}


function keyedPayload(key: Uint8Array | null, bytes: Uint8Array): string | null {
  if (!key || bytes.length < 17 || bytes[0] !== 1) return null;
  const iv = bytes.slice(1, 17);
  const ct = bytes.slice(17);
  const d = new Uint8Array(ct.length);
  
  
  // every keyed route request, so the 8x cut matters.
  const blocks: (Uint8Array | undefined)[] = [];
  for (let i = 0; i < ct.length; i++) {
    const bi = i >> 3;
    let ks = blocks[bi];
    if (!ks) {
      ks = keystreamBlock(key, iv, bi);
      blocks[bi] = ks;
    }
    d[i] = ct[i] ^ ks[i & 7];
  }
  let payload: string;
  try {
    payload = DEC_STRICT.decode(d);
  } catch {
    return null;
  }
  if (!macEquals(key, d, iv)) {
    return null;
  }
  return payload;
}


function keyedDecode(key: Uint8Array | null, bytes: Uint8Array): string | null {
  const payload = keyedPayload(key, bytes);
  if (payload === null || !/^https?:\/\//.test(payload)) return null;
  return payload;
}


export function encodeDest(dest: string): string {
  return routeKey ? prefix + b64uEncode(keyedToken(routeKey, dest)) : encodeDestLegacy(dest);
}


export function encodeDestLegacy(dest: string): string {
  return prefix + b64uEncode(ENC.encode(dest));
}


export function mintableDest(dest: string): boolean {
  let u: URL;
  try {
    u = new URL(dest);
  } catch {
    return false;
  }
  return u.protocol === "http:" || u.protocol === "https:";
}




export const NAVH = "/__zl_navh__";

const NAVP = "/__zl_prel__";

const NAVH_TAG = "zl:navh:";

export const NAVH_TTL_MS = 120_000;


let navHandleNonceFallback = 0;
function newNavHandleNonce(): string {
  const bytes = new Uint8Array(12);
  try {
    crypto.getRandomValues(bytes);
    return b64uEncode(bytes);
  } catch {
    return Date.now().toString(36) + "-" + (++navHandleNonceFallback).toString(36);
  }
}


export function encodeNavHandle(
  dest: string,
  ttlMs: number = NAVH_TTL_MS,
  rootClientId?: string,
): string | null {
  if (!routeKey || !mintableDest(dest)) return null;
  
  let origin = dest;
  try {
    origin = new URL(dest).origin;
  } catch {
    return null;
  }
  const validRoot =
    typeof rootClientId === "string" &&
    rootClientId.length > 0 &&
    rootClientId.length <= 256 &&
    !/[\u0000-\u001f\u007f]/.test(rootClientId)
      ? rootClientId
      : null;
  const binding = validRoot ? "\nroot:" + b64uEncode(ENC.encode(validRoot)) : "";
  return b64uEncode(keyedToken(
    routeKey,
    NAVH_TAG + String(Date.now() + ttlMs) + ":" + origin + "\nnonce:" + newNavHandleNonce() + binding,
  ));
}

interface NavHandleInfo {
  destination: string;
  rootClientId?: string;
  expires: number;
}

function decodeNavHandlePayload(token: string): NavHandleInfo | null {
  const bytes = b64uDecode(token);
  if (!bytes) return null;
  for (const k of routeKeys) {
    const payload = keyedPayload(k, bytes);
    if (payload === null || !payload.startsWith(NAVH_TAG)) continue;
    const rest = payload.slice(NAVH_TAG.length);
    const colon = rest.indexOf(":");
    if (colon < 0) continue;
    const exp = Number(rest.slice(0, colon));
    if (!Number.isFinite(exp)) return null;
    const fields = rest.slice(colon + 1).split("\n");
    const dest = fields[0];
    let rootClientId: string | undefined;
    const rootField = fields.find((field) => field.startsWith("root:"));
    if (rootField) {
      const rootBytes = b64uDecode(rootField.slice("root:".length));
      if (!rootBytes) continue;
      try {
        const candidate = DEC_STRICT.decode(rootBytes);
        if (
          candidate.length > 0 &&
          candidate.length <= 256 &&
          !/[\u0000-\u001f\u007f]/.test(candidate)
        ) rootClientId = candidate;
      } catch {
        continue;
      }
    }
    if (mintableDest(dest)) return { destination: dest, rootClientId, expires: exp };
  }
  return null;
}

function decodeNavHandleInfo(token: string, allowExpired = false): NavHandleInfo | null {
  const info = decodeNavHandlePayload(token);
  if (!info) return null;
  if (Date.now() <= info.expires) return info;
  
  return allowExpired ? info : null;
}


export function decodeNavHandle(token: string, opts?: {expired?: boolean}): string | null {
  return decodeNavHandleInfo(token, opts?.expired === true)?.destination ?? null;
}


export function decodeExpiredNavHandle(
  token: string,
): { destination: string; rootClientId?: string } | null {
  const info = decodeNavHandlePayload(token);
  return info && Date.now() > info.expires
    ? { destination: info.destination, rootClientId: info.rootClientId }
    : null;
}



export function decodeNavHandleRoot(token: string): string | null {
  
  return decodeNavHandlePayload(token)?.rootClientId ?? null;
}


function navMarkerTailDest(path: string): string | null {
  const i = path.indexOf("__zl_nav__/");
  if (i < 0 || i > 1) return null;
  const tail = path.slice(i + 11);
  const cut = tail.search(/[^A-Za-z0-9_-]/);
  const token = cut < 0 ? tail : tail.slice(0, cut);
  if (token.length === 0) return null;
  const bytes = b64uDecode(token);
  if (!bytes) return null;
  try {
    const dest = DEC_STRICT.decode(bytes);
    return dest.startsWith("http://") || dest.startsWith("https://") ? dest : null;
  } catch {
    return null;
  }
}


export function decodeNavHandlePath(tail: string, opts?: {expired?: boolean}): string | null {
  const slash = tail.indexOf("/");
  const token = slash < 0 ? tail : tail.slice(0, slash);
  const rest = slash < 0 ? "" : tail.slice(slash + 1);
  const dest = decodeNavHandle(token, opts);
  if (dest === null) return null;
  if (rest === "") return dest;
  
  if (rest.startsWith("/") || rest.startsWith("\\")) return null;
  
  if (rest.indexOf(NAVP) >= 0) {
    let cur = rest;
    for (let hop = 0; hop < 4 && cur.indexOf(NAVP) >= 0; hop++) {
      const seg = cur.slice(cur.indexOf(NAVP) + NAVP.length);
      try {
        cur = decodeURIComponent((seg.startsWith("/") ? seg.slice(1) : seg).split("#")[0]);
      } catch {
        return null;
      }
    }
    
    if (cur.charAt(0) !== "/" || cur.indexOf(NAVP) >= 0) return null;
    
    const peeledMarker = navMarkerTailDest(cur);
    if (peeledMarker !== null) return peeledMarker;
    try {
      const base = new URL(dest);
      const u = new URL(cur, base.origin + "/");
      /* #202: the handle binds to the minted origin. */
      if (u.origin !== base.origin) return null;
      return u.href;
    } catch {
      return null;
    }
  }
  
  const marked = navMarkerTailDest(rest);
  if (marked !== null) return marked;
  try {
    const u = new URL(rest, dest.endsWith("/") ? dest : dest + "/");
    
    if (u.origin !== new URL(dest).origin) return null;
    
    u.pathname = u.pathname.replace(
      /^\/((?:%2F)+)/,
      (_all: string, run: string) => "/" + "/".repeat(run.length / 3),
    );
    return u.href;
  } catch {
    return null;
  }
}


export function decodeClientUrl(u: URL): string | null {
  
  const d = decodeClientUrlNoHash(u);
  if (d === null) return null;
  return u.hash ? d.split("#")[0] + u.hash : d;
}

function decodeClientUrlNoHash(u: URL): string | null {
  
  if (u.pathname.startsWith("/__zl_nav__/")) {
    const bytes = b64uDecode(u.pathname.slice("/__zl_nav__/".length));
    if (!bytes) return null;
    try {
      const dest = DEC_STRICT.decode(bytes);
      return /^https?:\/\//.test(dest) ? dest + u.search : null;
    } catch { return null; }
  }
  
  const q = decodeQueryHandle(u);
  if (q !== null) return q.destination;
  if (u.pathname.startsWith(NAVH + "/")) {
    const d = decodeNavHandlePath(u.pathname.slice(NAVH.length + 1));
    return d === null ? null : d + u.search;
  }
  const d = decodePath(u.pathname);
  if (d !== null) return d + u.search;
  
  const rec = recoverPath(u.pathname);
  if (rec !== null) return rec + u.search;
  
  const legacy = decodeLegacyRoute(u.pathname);
  return legacy === null ? null : legacy + u.search;
}


export function buildNavHandleUrl(
  dest: string,
  ttlMs: number = NAVH_TTL_MS,
  rootClientId?: string,
): string | null {
  const token = encodeNavHandle(dest, ttlMs, rootClientId);
  if (token === null) return null;
  let u: URL;
  try {
    u = new URL(dest);
  } catch {
    return null;
  }
  
  const path =
    u.pathname === "/"
      ? ""
      : u.pathname.replace(
          /^(\/)(\/+)/,
          (_s: string, one: string, rest: string) => one + "%2F".repeat(rest.length),
        );
  
  return NAVH + "/" + token + path + u.search + u.hash;
}

/* ---- query-shape committed routes (Injector phase 2) -------------- */


export const NAVQ_PARAM = "zlNavh";


const NAVQ_NAV = "/__zl_nav__";
/* Engine-internal route roots, same lockstep rule (extensions/serve). */
const NAVQ_EXT = "/zl-ext/";
const NAVQ_CS = "/zl-cs/";
const NAVQ_WISP = "/wisp/";


export function queryHandleToken(search: string): string | null {
  const raw = search.startsWith("?") ? search.slice(1) : search;
  if (raw === "") return null;
  for (const part of raw.split("&")) {
    if (part.startsWith(NAVQ_PARAM + "=")) return part.slice(NAVQ_PARAM.length + 1);
  }
  return null;
}


export function queryHandlePathShaped(path: string): boolean {
  return (
    isEngineAsset(path) ||
    isEnginePath(path) ||
    path.startsWith(NAVH) ||
    path.startsWith(NAVP) ||
    path.startsWith(NAVQ_NAV) ||
    path.startsWith(NAVQ_EXT) ||
    path.startsWith(NAVQ_CS) ||
    path.startsWith(NAVQ_WISP)
  );
}


function navqEngineOrigin(token: string): string | null {
  const live = decodeNavHandle(token);
  const o =
    typeof live === "string"
      ? live
      : (decodeExpiredNavHandle(token)?.destination ?? null);
  if (typeof o !== "string") return null;
  try {
    return new URL(o).origin === o ? o : null;
  } catch {
    return null;
  }
}


export function decodeQueryHandle(u: URL, opts?: {expired?: boolean}): { destination: string; rootClientId?: string } | null {
  
  if (queryHandlePathShaped(u.pathname)) return null;
  const raw = u.search.startsWith("?") ? u.search.slice(1) : u.search;
  if (raw === "") return null;
  const parts = raw.split("&");
  const head = NAVQ_PARAM + "=";
  
  const keep: string[] = [];
  let origin: string | null = null;
  let root: string | undefined;
  for (const part of parts) {
    if (!part.startsWith(head)) {
      keep.push(part);
      continue;
    }
    const token = part.slice(head.length);
    const o = decodeNavHandle(token, opts);
    
    let live = false;
    if (typeof o === "string") {
      try {
        live = new URL(o).origin === o;
      } catch {
        live = false;
      }
    }
    if (!live) {
      
      if (navqEngineOrigin(token) === null) keep.push(part);
      continue;
    }
    if (origin === null) {
      origin = o;
      root = decodeNavHandleRoot(token) ?? undefined;
    }
    /* a later verifying token never rides the destination */
  }
  if (origin === null) return null;
  const cleaned = keep.length > 0 ? "?" + keep.join("&") : "";
  
  
  const navpCut = u.pathname.indexOf(NAVP + "/");
  if (navpCut < 0)
    return {
      destination: origin + restoreLeadingSlashes(u.pathname) + cleaned,
      rootClientId: root,
    };
  const parentPath = restoreLeadingSlashes(u.pathname.slice(0, navpCut));
  let cur: string;
  try {
    const first = u.pathname.slice(navpCut + NAVP.length);
    cur = decodeURIComponent((first.startsWith("/") ? first.slice(1) : first).split("#")[0]);
  } catch {
    return null;
  }
  for (let hop = 0; hop < 4 && cur.indexOf(NAVP + "/") >= 0; hop++) {
    const seg = cur.slice(cur.indexOf(NAVP + "/") + NAVP.length);
    try {
      cur = decodeURIComponent((seg.startsWith("/") ? seg.slice(1) : seg).split("#")[0]);
    } catch {
      return null;
    }
  }
  
  if (cur.indexOf(NAVP + "/") >= 0) return null;
  try {
    
    if (cur.startsWith(currentPrefix())) {
      const r = decodePath(cur) ?? recoverPath(cur);
      if (r && (r.startsWith("http://") || r.startsWith("https://")))
        return { destination: r, rootClientId: root };
    }
    const dest = new URL(cur, origin + parentPath);
    
    if (dest.origin !== origin) return null;
    return { destination: dest.href, rootClientId: root };
  } catch {
    return null;
  }
}


export function handleRouteShaped(u: URL): boolean {
  if (u.pathname.startsWith(NAVH + "/")) return true;
  return decodeQueryHandle(u) !== null;
}


export function escapeLeadingSlashes(path: string): string {
  return path.replace(
    /^(\/)(\/+)/,
    (_s: string, one: string, rest: string) => one + "%2F".repeat(rest.length),
  );
}
export function restoreLeadingSlashes(path: string): string {
  return path.replace(
    /^\/((?:%2F)+)/,
    (_all: string, run: string) => "/" + "/".repeat(run.length / 3),
  );
}


export function buildQueryHandleUrl(
  dest: string,
  ttlMs: number = NAVH_TTL_MS,
  rootClientId?: string,
): string | null {
  const token = encodeNavHandle(dest, ttlMs, rootClientId);
  if (token === null) return null;
  let u: URL;
  try {
    u = new URL(dest);
  } catch {
    return null;
  }
  if (queryHandlePathShaped(u.pathname)) {
    return null;
  }
  
  const rawSearch =
    u.search === ""
      ? []
      : (u.search.startsWith("?") ? u.search.slice(1) : u.search).split("&");
  const head = NAVQ_PARAM + "=";
  const kept: string[] = [];
  for (const part of rawSearch) {
    if (!part.startsWith(head)) {
      kept.push(part);
      continue;
    }
    
    if (navqEngineOrigin(part.slice(head.length)) === null) kept.push(part);
  }
  const search =
    kept.length === 0
      ? "?" + head + token
      : "?" + kept.join("&") + "&" + head + token;
  
  return escapeLeadingSlashes(u.pathname) + search + u.hash;
}




export const NAVSET_PATH = "/zlsw/navset";


export function rawQueryParam(search: string, name: string): string | null {
  const raw = search.startsWith("?") ? search.slice(1) : search;
  if (raw === "") return null;
  const head = name + "=";
  for (const part of raw.split("&")) {
    if (part.startsWith(head)) {
      const v = part.slice(head.length);
      return v === "" ? null : v;
    }
  }
  return null;
}


function stripEngineNavq(rawSearch: string): string[] {
  if (rawSearch === "") return [];
  const head = NAVQ_PARAM + "=";
  const kept: string[] = [];
  for (const part of rawSearch.split("&")) {
    if (!part.startsWith(head)) { kept.push(part); continue; }
    if (navqEngineOrigin(part.slice(head.length)) === null) kept.push(part);
  }
  return kept;
}


export function cleanCommitTail(dest: string): string | null {
  let u: URL;
  try { u = new URL(dest); } catch { return null; }
  if (queryHandlePathShaped(u.pathname)) return null;
  const kept = stripEngineNavq(u.search.startsWith("?") ? u.search.slice(1) : u.search);
  const search = kept.length === 0 ? "" : "?" + kept.join("&");
  return escapeLeadingSlashes(u.pathname) + search + u.hash;
}


export function buildNavSetUrl(
  dest: string,
  ttlMs: number = NAVH_TTL_MS,
  rootClientId?: string,
): { url: string; token: string } | null {
  const token = encodeNavHandle(dest, ttlMs, rootClientId);
  const tail = token === null ? null : cleanCommitTail(dest);
  if (!token || !tail) return null;
  return {
    url: NAVSET_PATH + "?h=" + token + "&u=" + b64uEncode(ENC.encode(tail)),
    token,
  };
}



export function decodeCommittedHandle(
  u: URL,
  token: string,
  opts?: { expired?: boolean },
): { destination: string; rootClientId?: string } | null {
  if (queryHandlePathShaped(u.pathname)) return null;
  const o = decodeNavHandle(token, opts);
  if (typeof o !== "string") return null;
  let originOnly = false;
  try { originOnly = new URL(o).origin === o; } catch { originOnly = false; }
  if (!originOnly) return null;
  const kept = stripEngineNavq(u.search.startsWith("?") ? u.search.slice(1) : u.search);
  const cleaned = kept.length > 0 ? "?" + kept.join("&") : "";
  return {
    destination: o + restoreLeadingSlashes(u.pathname) + cleaned,
    rootClientId: decodeNavHandleRoot(token) ?? undefined,
  };
}


export function keyedSiteToken(origin: string): string | null {
  if (!routeKey) return null;
  return b64uEncode(destMac(routeKey, ENC.encode(origin), 4));
}



function tailBytes(path: string): Uint8Array | null {
  if (!path.startsWith(prefix)) return null;
  return b64uDecode(path.slice(prefix.length).split(/[?#]/)[0]);
}


export function looksKeyedToken(path: string): boolean {
  const bytes = tailBytes(path);
  return !!bytes && bytes.length >= 17 && bytes[0] === 1;
}


export function decodePath(path: string): string | null {
  const bytes = tailBytes(path);
  if (!bytes) return null;
  if (bytes.length >= 17 && bytes[0] === 1) {
    for (const key of routeKeys) {
      const dest = keyedDecode(key, bytes);
      if (dest) return dest;
    }
    return null;
  }
  
  let dest: string;
  try {
    dest = DEC_STRICT.decode(bytes);
  } catch {
    return null;
  }
  return /^https?:\/\//.test(dest) ? dest : null;
}


export function recoverPath(path: string): string | null {
  const out = recoverPathFrom(path, path.indexOf(prefix), prefix);
  if (out) return out;
  
  if (prefix !== "/zl/") return recoverPathFrom(path, path.indexOf("/zl/"), "/zl/");
  return null;
}


function recoverPathFrom(path: string, i: number, seg: string): string | null {
  if (i < 0) return null;
  const tail = path.slice(i + seg.length).split(/[?#]/)[0];
  if (tail.length < 23 || tail.length > 2048) return null;
  
  
  
  let maxL = 0;
  while (maxL < tail.length && B64URL.indexOf(tail[maxL]) >= 0) maxL++;
  if (maxL < 23) return null;
  const bytes = b64uDecodeLenient(tail.slice(0, maxL)); // #423: lenient, tails are concatenated
  if (!bytes || bytes.length < 24 || bytes[0] !== 1) return null;
  const iv = bytes.slice(1, 17);
  const ct = bytes.slice(17);
  for (const key of routeKeys) {
    // Gate: the first decrypted body bytes must read "http(s)://".
    const ks0 = keystreamBlock(key, iv, 0);
    let gate = "";
    for (let b = 0; b < 8; b++) gate += String.fromCharCode((ct[b] ?? 0) ^ ks0[b]);
    if (!gate.startsWith("http://") && !gate.startsWith("https://")) continue;
    
    const d = new Uint8Array(ct.length);
    const blocks: (Uint8Array | undefined)[] = [];
    for (let k = 0; k < ct.length; k++) {
      const bi = k >> 3;
      let ks = blocks[bi];
      if (!ks) {
        ks = keystreamBlock(key, iv, bi);
        blocks[bi] = ks;
      }
      d[k] = ct[k] ^ ks[k & 7];
    }
    for (let L = 23; L <= maxL; L++) {
      if (L % 4 === 1) continue; // never a full b64u token boundary
      const cand = d.slice(0, ((3 * L) >> 2) - 17);
      if (!macEquals(key, cand, iv)) {
        continue;
      }
      let dest: string;
      try {
        dest = DEC_STRICT.decode(cand);
      } catch {
        continue;
      }
      if (!/^https?:\/\//.test(dest)) continue;
      return dest + tail.slice(L);
    }
  }
  return null;
}


export function recoverJoinedPath(path: string): string | null {
  if (isEnginePath(path)) return decodePath(path) ?? recoverPath(path);
  if (!/^\/https?:\/\/[^\/]/.test(path)) return null;
  return recoverPath(path);
}


export function recoverSchemeGlued(u: URL): string | null {
  const h = u.host.toLowerCase();
  if (h !== "http" && h !== "https") return null;
  const pn = u.pathname;
  if (!pn.startsWith("//")) return null;
  let inner: URL;
  try {
    inner = new URL(h + ":" + pn);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(inner.protocol)) return null;
  const p = inner.pathname;
  if (isEnginePath(p)) return decodePath(p) ?? recoverPath(p);
  if (/^\/https?:\/\/[^\/]/.test(p)) return recoverPath(p);
  return null;
}


export function decodeLegacyRoute(path: string): string | null {
  const m = /^\/([^/]+)\/([A-Za-z0-9_-]+)$/.exec(path);
  if (!m) return null;
  const seg = m[1];
  const tail = m[2];
  if (seg === undefined || tail === undefined) return null;
  if (prefix !== "/" + seg + "/" && seg !== "zl") return null;
  const bytes = b64uDecode(tail);
  if (!bytes) return null;
  if (bytes.length >= 17 && bytes[0] === 1) {
    
    for (const key of routeKeys) {
      const dest = keyedDecode(key, bytes);
      if (dest) return dest;
    }
    return null;
  }
  let dest: string;
  try {
    dest = DEC_STRICT.decode(bytes);
  } catch {
    return null;
  }
  return /^https?:\/\//.test(dest) ? dest : null;
}


export function legacyRouteShaped(path: string): boolean {
  const m = /^\/([^/]+)\/([A-Za-z0-9_-]+)$/.exec(path);
  if (!m) return false;
  const seg = m[1];
  return prefix === "/" + seg + "/" || seg === "zl";
}


export function isOpaqueUrl(u: URL): boolean {
  return u.protocol !== "http:" && u.protocol !== "https:";
}


export function isWorkerDestination(d: string): boolean {
  return d === "worker" || d === "sharedworker";
}


export function isEngineAsset(path: string): boolean {
  
  if (path === "/zlsw" || path.startsWith("/zlsw/")) return true;
  switch (path) {
    case "/sw.js":
    case "/bootstrap.js":
    case "/evalrw.js":
    case "/prelude.js":
    case "/worker-prelude.js":
    case "/devtools.html":
    case "/devtools.js":
    case "/index.html":
    case "/rewriter_wasm.js":
    case "/rewriter_wasm_bg.wasm":
      return true;
    
    default:
      return false;
  }
}


export function engineOwnedPath(path: string): boolean {
  if (isEngineAsset(path)) return true;
  if (path.startsWith("/__zl_")) return true;
  if (path.startsWith("/zlsw")) return true;
  if (path.startsWith("/zl-")) return true;
  if (path.startsWith("/libcurl")) return true;
  if (prefix !== "/" && path.startsWith(prefix)) return true;
  if ((path.split("/")[1] ?? "") === "zl") return true;
  return false;
}


export function unwrapDest(dest: string): string {
  let cur = dest;
  for (let hop = 0; hop < 8; hop++) {
    if (!/^https?:\/\//.test(cur)) return cur;
    let u: URL;
    try {
      u = new URL(cur);
    } catch {
      return cur;
    }
    if (!isEnginePath(u.pathname)) return cur;
    const inner = decodePath(u.pathname);
    if (!inner || inner === cur) return cur;
    cur = inner;
  }
  return cur;
}


export function referrerDest(referrer: string, path: string): string | null {
  let ref: URL;
  try {
    ref = new URL(referrer);
  } catch {
    return null;
  }
  let pageDest = isEnginePath(ref.pathname) ? decodePath(ref.pathname) : null;
  
  if (!pageDest && ref.pathname.startsWith(NAVQ_NAV + "/")) {
    const bytes = b64uDecode(ref.pathname.slice(NAVQ_NAV.length + 1).split(/[?#]/)[0]);
    if (bytes) {
      try {
        const d = DEC_STRICT.decode(bytes);
        if (/^https?:\/\//.test(d)) pageDest = d;
      } catch {
        /* not UTF-8: not a marker payload */
      }
    }
  }
  
  if (!pageDest) {
    const q = decodeQueryHandle(ref);
    if (q !== null) pageDest = q.destination;
  }
  if (!pageDest) return null;
  let home: URL;
  try {
    home = new URL(pageDest);
  } catch {
    return null;
  }
  if (home.protocol !== "http:" && home.protocol !== "https:") return null;
  try {
    
    // directory-relative tail ("img/x.png" from /a/b/page.html) must
    // land in the page's directory. Absolute paths (leading "/")
    // still resolve to the origin root, unchanged.
    return new URL(path, home).href;
  } catch {
    return null;
  }
}



function passChallengeHome(homeOrigin?: string | null, routePath?: string | null): string | null {
  if (homeOrigin && /^https?:/i.test(homeOrigin)) {
    try {
      return new URL(homeOrigin).origin;
    } catch {
      return null;
    }
  }
  if (routePath && routePath.startsWith(NAVH + "/")) {
    const tail = routePath.slice(NAVH.length + 1);
    const cut = tail.indexOf("/");
    const token = cut < 0 ? tail : tail.slice(0, cut);
    const dest = decodeNavHandle(token);
    if (dest) {
      try {
        return new URL(dest).origin;
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function passChallengeRedirFixed(
  dest: string,
  engineOrigin: string,
  homeOrigin?: string | null,
  routePath?: string | null,
): string | null {
  let u: URL;
  try {
    u = new URL(dest);
  } catch {
    return null;
  }
  const raw = u.searchParams.get("redir");
  if (!raw) return null;
  let path: string;
  let tailQuery = "";
  
  if (raw.startsWith("http://") || raw.startsWith("https://")) {
    let r: URL;
    try {
      r = new URL(raw);
    } catch {
      return null;
    }
    if (r.origin !== engineOrigin) return null;
    path = r.pathname;
    tailQuery = r.search.startsWith("?") ? r.search.slice(1) : "";
  } else {
    const q = raw.indexOf("?");
    path = q < 0 ? raw : raw.slice(0, q);
    tailQuery = q < 0 ? "" : raw.slice(q + 1);
  }
  
  let decoded: string | null;
  if (path.startsWith(NAVH + "/")) {
    
    decoded = decodeNavHandlePath(path.slice(NAVH.length + 1));
  } else if (isEnginePath(path)) {
    decoded = decodePath(path);
  } else {
    decoded = null;
  }
  
  if (!decoded) {
    const home = passChallengeHome(homeOrigin, routePath);
    if (home) {
      try {
        const rebuilt = new URL(path + (tailQuery ? "?" + tailQuery : ""), home);
        if (rebuilt.origin === new URL(home).origin) {
          const out258 = new URL(dest);
          out258.searchParams.set("redir", rebuilt.href);
          return out258.href;
        }
      } catch {
        
      }
    }
  }
  if (!decoded || !(decoded.startsWith("http://") || decoded.startsWith("https://"))) return null;
  const out = new URL(dest);
  out.searchParams.set("redir", tailQuery ? decoded + "?" + tailQuery : decoded);
  return out.href;
}

