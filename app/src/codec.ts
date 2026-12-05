/* URL codec (TS side mirrors crates/rewriter/src/encode.rs).
   Destination encoded as base64url under a configurable prefix. The
   prefix is swappable so the URL shape can rotate (Phase 2): the SW
   accepts an zl:config message to change the prefix at runtime, so a
   deployment can rotate its path shape without a client rebuild.

   Issue #32 removed the "mirror" scheme (encode the destination
   verbatim under /m/): it placed the real upstream URL in the
   address bar, history and every page-visible route string, which is
   the exact leak class #32 closes. setScheme now takes a prefix
   only; a persisted mirror config coerces to the default scheme on
   restore, and zl:config rejects a scheme field other than "b64u".

   Bug-scout note: the SW previously hard-coded "/j/" in its route
   check, the JsRewriter ctor and rewriteCss calls while decoding used
   the rotated prefix: encoding and decoding disagreed after an
   zl:config rotation. Everything now goes through the helpers below.

   Issue #55 closes the same leak class one layer down: a base64url
   tail is reversible by anyone, the host browser included. With a
   SW-realm route key active (setRouteKey, loaded by the SW from
   ./routekey), encodeDest mints keyed tokens (0x01 || IV || dest XOR
   keystream) that only decode with that key, so a browser-visible
   route string carries no recoverable destination. Dual decode keeps
   pre-#55 routes working: legacy tails always decode; a keyed token
   without the key fails closed to null. The worker prelude keeps the
   legacy encoding (encodeDestLegacy): the prelude realm holds no
   key - a documented limit. */

const B64URL =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/* Runtime-configurable route prefix. The default must match
   crates/rewriter/src/config.rs (RewriteConfig::default). */
let prefix = "/j/";

/* Control-plane torture fix: the prefix is the engine's most
   privileged knob - isEnginePath (route classification), decodePath
   and every minted route hang off it - yet setScheme accepted any
   string. A poisoned value did not just break routing: "" and "/"
   collapse isEnginePath to true for EVERY same-origin path, so the
   host's own pages classify as proxied pages and the host-only gate
   refuses zl:config and even zl:doctor - a self-lockout the
   persisted route-config then survives every restart with. The
   grammar is one segment of engine-safe charset, and the reserved
   roots (navguard marker, NAVH handles, extension routes, the
   zlsw-register boot page) can never become the engine prefix. */
const SCHEME_PREFIX_RE = /^\/[A-Za-z0-9_-]{1,32}\/$/;
const RESERVED_SCHEME_SEGMENTS = new Set([
  "__zl_nav__",
  "__zl_navh__",
  "zl-ext",
  "zl-cs",
  "zlsw-register",
]);

/** True when p is a safe route prefix ("/segment/" form, engine-safe
    charset, not a reserved engine root). The zl:config seam refuses
    anything else honestly; the persisted-route restore falls back to
    the default shape for anything else. */
export function validSchemePrefix(p: unknown): p is string {
  if (typeof p !== "string" || !SCHEME_PREFIX_RE.test(p)) return false;
  const seg = p.slice(1, -1);
  /* The "__zl" namespace is engine-internal by convention (navguard
     marker, NAVH handles); refusing it wholesale also covers roots
     that do not exist yet. */
  if (seg.startsWith("__zl") || RESERVED_SCHEME_SEGMENTS.has(seg)) return false;
  return true;
}

/** Applies the route prefix; returns false (unchanged) for a value
    validSchemePrefix rejects. Callers that owe the sender an answer
    must refuse honestly on false instead of applying silently. */
export function setScheme(p: string): boolean {
  if (!validSchemePrefix(p)) return false;
  prefix = p;
  return true;
}

export function currentPrefix(): string {
  return prefix;
}

/** True when a same-origin request path belongs to the engine (as
    opposed to engine assets like /sw.js, /bootstrap.js, /devtools.html).
    Must stay in lockstep with decodePath. */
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
  // #423: reject impossible lengths (len % 4 === 1) up front.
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
  // #423: leftover bits must be zero, so each byte string has
  // exactly one valid encoding.
  if (bits > 0 && (buf & ((1 << bits) - 1)) !== 0) return null;
  return new Uint8Array(out);
}
/** b64u -> strict UTF-8 text, or null on bad input. Decodes the navset
   route's u= clean-tail parameter. */
export function b64uDecodeText(t: string): string | null {
  const b = b64uDecode(t);
  if (!b) return null;
  try { return DEC_STRICT.decode(b); } catch { return null; }
}

/** #423 follow-up: recoverPath alone consumes concatenated tails
    (<token><plaintext rest>), whose trailing chars are arbitrary
    b64u letters, so it decodes leniently - trailing bits dropped,
    partial groups kept - exactly like the pre-#423 decoder. Route
    decoding stays canonical-only via b64uDecode. */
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

/** SW-realm route key: 16 raw bytes, or null for the legacy codec.
    Page and worker realms never hold a copy, so their own module
    instances keep the legacy encoding by construction. */
let routeKey: Uint8Array | null = null;

/** Decode history: every key this deployment minted, newest first.
    Minting uses routeKey (the newest); decodePath tries each key in
    order, so a restart that minted a fresh key keeps routes already
    handed to pages, history and the address bar decodable instead of
    stranding them (#55). */
let routeKeys: Uint8Array[] = [];

/** Activate the keyed codec (base64url of 16 raw bytes), or null to
    return to the legacy codec. Anything that is not a decodable
    16-byte key degrades to legacy - never a half-keyed state. */
export function setRouteKey(b64: string | null): void {
  const bytes = b64 === null ? null : b64uDecode(b64);
  routeKey = bytes && bytes.length === 16 ? bytes : null;
  routeKeys = routeKey ? [routeKey] : [];
}

/** Activate the keyed codec with the full decode history (base64url
    of 16 raw bytes each, newest first, as loaded from ./routekey).
    Same degraded rule as setRouteKey: anything that is not a
    decodable 16-byte key is dropped; an empty list is the legacy
    codec. The first entry is the minting key. */
export function setRouteKeys(b64s: string[]): void {
  const keys = b64s
    .map((b) => b64uDecode(b))
    .filter((k): k is Uint8Array => !!k && k.length === 16);
  routeKeys = keys;
  routeKey = keys[0] ?? null;
}

/** #609: the live minting custody. "keyed" while a route key is
    held, "legacy" when storage is unavailable and minting falls to
    the browser-decodable legacy codec (the documented compat
    mode). Strict-opacity hosts read this to tell a policy refusal
    from a degraded one; the same fact names the codec of every
    minted route in zl:mint replies. */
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

/** One SipHash-2-4 round, the reference schedule (veorq/SipHash): v2
    gets no extra rotation after v3^=v2 and v0 none after v3^=v0. The
    token format is pinned by interop tests on both sides, so the PRF
    it rests on is pinned with it. */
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

/** SipHash-2-4 over msg with the 128-bit key, 64-bit result. */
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
  /* #100: the u64 length word keeps only the length's low byte
     ((len as u64) << 56 on the Rust side); an unmasked BigInt kept
     the high bits, so destinations >= 255 bytes minted an IV the
     Rust decode rejected as a rotation. */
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

/** Keystream block j: SipHash over IV || u32le(j) || domain 3. */
function keystreamBlock(key: Uint8Array, iv: Uint8Array, j: number): Uint8Array {
  return u64le(siphash24(key, concatBytes(iv, u32le(j), new Uint8Array([3]))));
}

/** Two SipHash MACs of the destination (domains 1 and 2) form the
    token IV: the IV is bound to the destination, so decode can verify
    a token was minted with the same key. */
function destMac(key: Uint8Array, dest: Uint8Array, dom: number): Uint8Array {
  return u64le(siphash24(key, concatBytes(dest, new Uint8Array([dom]))));
}

/** Constant-time MAC check (#203): fold all 16 bytes into one diff
    instead of early-exiting on the first mismatched byte. */
function macEquals(key: Uint8Array, data: Uint8Array, iv: Uint8Array): boolean {
  const mac = concatBytes(destMac(key, data, 1), destMac(key, data, 2));
  let diff = 0;
  for (let i = 0; i < 16; i++) diff |= mac[i] ^ iv[i];
  return diff === 0;
}

/** Mint a v1 keyed token: 0x01 || IV(16) || dest XOR keystream. */
function keyedToken(key: Uint8Array, dest: string): Uint8Array {
  const d = ENC.encode(dest);
  const iv = concatBytes(destMac(key, d, 1), destMac(key, d, 2));
  const out = new Uint8Array(d.length + 17);
  out[0] = 1;
  out.set(iv, 1);
  for (let i = 0; i < d.length; i++) out[17 + i] = d[i] ^ keystreamBlock(key, iv, i >> 3)[i & 7];
  return out;
}

/** Decode a v1 keyed token body to its MAC-verified payload string.
    Fails closed (null) on: no key, invalid UTF-8 or an IV that does
    not reproduce (wrong key, tampered token). The payload bound is
    the caller's: route tokens require an http(s) destination, the
    #63 navigation-handle payload carries its own tag. */
function keyedPayload(key: Uint8Array | null, bytes: Uint8Array): string | null {
  if (!key || bytes.length < 17 || bytes[0] !== 1) return null;
  const iv = bytes.slice(1, 17);
  const ct = bytes.slice(17);
  const d = new Uint8Array(ct.length);
  // One keystream block covers 8 body bytes; cache per block instead
  // of re-running SipHash for every single byte. This decode runs on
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

/** Route-token decode: keyedPayload plus the http(s) destination
    bound - the engine routes nothing else, so anything else is not a
    valid token. Mirrors keyed_decode in crates/rewriter/src/encode.rs
    byte for byte. */
function keyedDecode(key: Uint8Array | null, bytes: Uint8Array): string | null {
  const payload = keyedPayload(key, bytes);
  if (payload === null || !/^https?:\/\//.test(payload)) return null;
  return payload;
}

/** Absolute destination URL -> engine-local path. Keyed (opaque)
    when a route key is active, legacy base64url otherwise. */
export function encodeDest(dest: string): string {
  return routeKey ? prefix + b64uEncode(keyedToken(routeKey, dest)) : encodeDestLegacy(dest);
}

/** Legacy base64url route, keyed or not. The SW uses it only where
    the receiver cannot hold the key (worker prelude init lines). */
export function encodeDestLegacy(dest: string): string {
  return prefix + b64uEncode(ENC.encode(dest));
}

/** zl:mint request validation (#54 residual 1): the SW mints a route
    only for engine-routable absolute http(s) destinations, mirroring
    the keyedDecode bound. Admitting zl:mint to proxied pages grants
    no new capability - the legacy codec is page-public and a page
    could always encode any destination itself. */
export function mintableDest(dest: string): boolean {
  let u: URL;
  try {
    u = new URL(dest);
  } catch {
    return false;
  }
  return u.protocol === "http:" || u.protocol === "https:";
}

/* ---- opaque initial-navigation handles (issue #63, #54 design D) --- */

/** Handle route marker: the engine-origin path a host navigates a
    frame to instead of a plaintext ?url= embed. The tail is a keyed
    token carrying the handle payload, so the address bar, history
    and the network panel see an opaque token only. */
export const NAVH = "/__zl_navh__";
/* The #101 parent-relative re-anchor marker, duplicated from
   bootstrap/navguard so codec stays import-free (the SW, worker
   and test realms all load it standalone). Keep in lockstep. */
const NAVP = "/__zl_prel__";
/** Payload tag: disjoint from any http(s) destination string, so a
    handle token can never collide with a route token's payload. */
const NAVH_TAG = "zl:navh:";
/** Mint-to-navigate window (ms). Short by design: the handle covers
    the initial load only. */
export const NAVH_TTL_MS = 120_000;

/* Two windows can mint the same destination in one millisecond. The
   random suffix keeps their one-use cookie-context associations apart. */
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

/** Mint an opaque navigation handle for an absolute http(s)
    destination: b64u of a keyed token whose payload starts with
    NAVH_TAG || expiry || ":" || origin and carries authenticated
    nonce / optional host-root metadata. #144: the origin is the
    destination's scheme://host only - the real path and query ride
    as the visible handle-URL suffix (buildNavHandleUrl), so
    pathname-routed SPAs see a routable location while the host stays
    opaque; legacy tokens carry the full destination and still
    decode. Stateless by construction -
    nothing to persist, so a SW restart cannot strand it - and decode
    walks the full route-key history, so a minted handle survives a
    key rotation too. The optional host-root binding lets an already
    open proxied frame recover its cookie profile after a worker
    restart, without exposing the host client id in the URL. TTL-only,
    not single-use: the issue allows
    either, and single-use would need SW-side state that a restart
    could strand (the exact cold-start hazard it warns about). Null =
    no route key (storage degraded) or a non-mintable destination:
    the SW refuses instead of answering a legacy-shape handle, which
    would carry the destination decodably - the leak #63 exists to
    stop. */
export function encodeNavHandle(
  dest: string,
  ttlMs: number = NAVH_TTL_MS,
  rootClientId?: string,
): string | null {
  if (!routeKey || !mintableDest(dest)) return null;
  /* #144: the payload names the origin, never the full destination;
     the real path and query are the visible handle-URL suffix. */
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
  /* #633: derived context (Referer, initiator, widget page-URL
     params) may recover from an expired handle whose MAC still
     verifies - the same trust #385 grants navigation re-mint.
     Committed-route decode stays live-only. */
  return allowExpired ? info : null;
}

/** Handle tail -> destination, or null (bad tail, no key held, wrong
    tag, non-mintable destination, or expired; opts.expired recovers
    derived context from a MAC-verified expired token, #633). */
export function decodeNavHandle(token: string, opts?: {expired?: boolean}): string | null {
  return decodeNavHandleInfo(token, opts?.expired === true)?.destination ?? null;
}

/** #385: an expired token whose MAC still verifies is one this engine
    minted; navigation re-mint uses this to recover the destination and
    the host-root binding without widening what a page can reach.
    Null = a tampered or wrong-key token (fails closed), no key held,
    or a token that is still live (live paths keep decodeNavHandle). */
export function decodeExpiredNavHandle(
  token: string,
): { destination: string; rootClientId?: string } | null {
  const info = decodeNavHandlePayload(token);
  return info && Date.now() > info.expires
    ? { destination: info.destination, rootClientId: info.rootClientId }
    : null;
}


/** Recover the authenticated host-client binding from an opaque
    navigation route after a service-worker restart. */
export function decodeNavHandleRoot(token: string): string | null {
  /* The opaque route expiry limits navigation. Its authenticated host
     binding also serves an already-open document after a worker
     restart, so that binding remains readable after the route expires. */
  return decodeNavHandlePayload(token)?.rootClientId ?? null;
}

/* #612: a navguard NAV marker inside a handle tail is an engine
   route the page re-anchored, never a site path: the marker tail is
   b64u of an absolute destination. Decode it instead of composing
   the minted origin with the marker, which dialed
   <site>/__zl_nav__/<b64> upstream (the google.com 404). A
   marker-shaped tail that does not decode keeps the honest
   composition; only a clean decode intercepts. */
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

/** #144: resolve a full NAVH route tail - <token>, or <token>/
    <real path> on the new shape - to the destination it names. New
    tokens carry the origin only, so the visible path suffix resolves
    against it from the root; legacy tokens carry the full
    destination and arrive tailless. Null = a bad or expired token,
    or an unresolvable tail - the honest strand, never a guess. */
export function decodeNavHandlePath(tail: string, opts?: {expired?: boolean}): string | null {
  const slash = tail.indexOf("/");
  const token = slash < 0 ? tail : tail.slice(0, slash);
  const rest = slash < 0 ? "" : tail.slice(slash + 1);
  const dest = decodeNavHandle(token, opts);
  if (dest === null) return null;
  if (rest === "") return dest;
  /* #202: exactly one separator after the token. A "//" (or "\/")
     tail reads protocol-relative under URL resolution and would
     escape the minted origin. */
  if (rest.startsWith("/") || rest.startsWith("\\")) return null;
  /* A #101 prel tail on the handle route is the NEWER virtual state
     (a re-anchored pushState/assign minted by vloc), not site path:
     peel it and discard the visible path before the marker, SW-side
     parity with vloc's fromNative. Reading the tail verbatim leaked
     the engine markers into the upstream path (the google.com/ai
     reload-404 class). Stacked tails peel to the deepest (newest)
     level, bounded. */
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
    /* vloc mints root-relative virtual paths; anything else, or a
       stack deeper than 4, is the honest null, never a guess. */
    if (cur.charAt(0) !== "/" || cur.indexOf(NAVP) >= 0) return null;
    /* #612: the peeled virtual path can itself be marker-shaped. */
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
  /* #612: an unpeeled marker-shaped tail is an engine route too. */
  const marked = navMarkerTailDest(rest);
  if (marked !== null) return marked;
  try {
    const u = new URL(rest, dest.endsWith("/") ? dest : dest + "/");
    /* #202: the handle binds to the minted origin; a tail resolving
       anywhere else is the honest-null strand, never a guess. */
    if (u.origin !== new URL(dest).origin) return null;
    /* #202: builder-escaped surplus leading slashes (a "%2F" run
       opening the path) restore to the real "//" pathname. */
    u.pathname = u.pathname.replace(
      /^\/((?:%2F)+)/,
      (_all: string, run: string) => "/" + "/".repeat(run.length / 3),
    );
    return u.href;
  } catch {
    return null;
  }
}

/** #151: a controlled page's client URL is either a /j/ route or a
    #144 NAVH handle. decodePath alone cannot resolve a NAVH client:
    it returns null there, and the historical
    decodePath(pathname) + search derivation coerced that null into
    the truthy string "null" - a garbage destination that matches no
    host pattern, silently stranding every extension message sent
    from a handle-navigated page. Every client-URL-to-destination
    derivation goes through here. */
export function decodeClientUrl(u: URL): string | null {
  /* #543: every arm decodes pathname+search and never the hash, but a
     committed route can carry the destination fragment raw (NAVH and
     query handles, marker and mapped Location/Refresh routes mint
     fragment-free payloads). The native fragment is the committed one
     and wins over any payload hash (the pre-#543 shape); without one
     the payload survives unchanged. */
  const d = decodeClientUrlNoHash(u);
  if (d === null) return null;
  return u.hash ? d.split("#")[0] + u.hash : d;
}

function decodeClientUrlNoHash(u: URL): string | null {
  /* #428: navguard's key-free marker is a real engine route too.
     The request path already decodes it, but the shared page/anchor
     oracle did not, so popup handoff could not recover its target. */
  if (u.pathname.startsWith("/__zl_nav__/")) {
    const bytes = b64uDecode(u.pathname.slice("/__zl_nav__/".length));
    if (!bytes) return null;
    try {
      const dest = DEC_STRICT.decode(bytes);
      return /^https?:\/\//.test(dest) ? dest + u.search : null;
    } catch { return null; }
  }
  /* Injector phase 2: a query-shape client carries its route token in
     the search and its real destination path in the path, so every
     client-URL-to-destination derivation (extensions, cookies,
     virtual origins) inherits the shape through this shared seam. */
  const q = decodeQueryHandle(u);
  if (q !== null) return q.destination;
  if (u.pathname.startsWith(NAVH + "/")) {
    const d = decodeNavHandlePath(u.pathname.slice(NAVH.length + 1));
    return d === null ? null : d + u.search;
  }
  const d = decodePath(u.pathname);
  if (d !== null) return d + u.search;
  /* #732: a keyed JS literal with a file-shaped path mints the
     path-preserving split route (origin token + verbatim path);
     strict decodePath refuses the tail, but the fetch seam already
     recovers it via recoverPath. The page/anchor oracle must fall
     back the same way or zl:decodeRoutes nulls routes the SW can
     actually fetch, and consumers such as the guest swshim scope
     check fail closed with a misleading "Origin" error. */
  const rec = recoverPath(u.pathname);
  if (rec !== null) return rec + u.search;
  /* #107 phase 2: the content-origin SW keeps the default "/j/"
     prefix (only the UI origin receives zl:config), while the LB
     split-origin navigation embeds legacy "/zl/<b64u>" routes on the
     content origin. decodePath refuses them under the default
     prefix; decodeLegacyRoute accepts the reserved "zl" segment
     regardless of prefix, so fall back instead of nulling the
     destination. */
  const legacy = decodeLegacyRoute(u.pathname);
  return legacy === null ? null : legacy + u.search;
}

/** #144: mint the full handle route URL for an absolute http(s)
    destination: NAVH + "/" + <origin-only token> + <real path> +
    <real query>. The path and query are visible by design - the
    recorded #144 decision (docs/security.md) - so pathname-routed
    SPAs see a routable location while the host stays opaque to the
    browser, history and extensions. A bare "/" destination omits
    the suffix. Null = no route key or a non-mintable destination;
    the caller keeps the legacy ?url= embed. */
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
  /* #202: surplus leading slashes are percent-escaped in the visible
     path (decode restores them); a raw "//" after the token reads
     protocol-relative on the decode side. ponytail: a genuine
     "%2F"-initial path then round-trips to "//" - the double-slash
     pathname is the real-world case, the %2F one pathological. */
  const path =
    u.pathname === "/"
      ? ""
      : u.pathname.replace(
          /^(\/)(\/+)/,
          (_s: string, one: string, rest: string) => one + "%2F".repeat(rest.length),
        );
  /* #543: the destination fragment rides the committed URL only
     (the token payload stays origin-only and the browser strips
     fragments before fetch interception), so an initial navigation
     with a fragment keeps a real location.hash and native anchor
     scroll in the NAVH path shape - the contract buildQueryHandleUrl
     already had. The decode is untouched: it reads pathname and
     search, never the fragment. */
  return NAVH + "/" + token + path + u.search + u.hash;
}

/* ---- query-shape committed routes (Injector phase 2) -------------- */

/** Committed query-route param: with the host's queryRoutes opt-in
    (zl:config), zl:navHandle mints the opaque initial-navigation
    token into the QUERY STRING instead of a path prefix, so the
    committed URL is <real path>?<real query>&zlNavh=<token>. The
    LegacyUnforgeable constraint (window.location cannot be shimmed)
    means only the committed-URL shape fixes pathname reads; with the
    token in the query, location.pathname IS the real destination
    path natively. Engine-owned name: a page-supplied zlNavh value
    that does not MAC-verify is never a route token. */
export const NAVQ_PARAM = "zlNavh";

/* The navguard marker, duplicated like NAVP so codec stays
   import-free. Keep in lockstep with bootstrap/navguard. */
const NAVQ_NAV = "/__zl_nav__";
/* Engine-internal route roots, same lockstep rule (extensions/serve). */
const NAVQ_EXT = "/zl-ext/";
const NAVQ_CS = "/zl-cs/";
const NAVQ_WISP = "/wisp/";

/** Raw search string -> the zlNavh param value, or null. Raw on
    purpose: the committed query round-trips byte-faithfully (no
    URLSearchParams re-encode), and a percent-encoded impostor value
    fails the b64u decode downstream instead of decoding into a
    token. */
export function queryHandleToken(search: string): string | null {
  const raw = search.startsWith("?") ? search.slice(1) : search;
  if (raw === "") return null;
  for (const part of raw.split("&")) {
    if (part.startsWith(NAVQ_PARAM + "=")) return part.slice(NAVQ_PARAM.length + 1);
  }
  return null;
}

/** The query-handle path contract: the exact set of engine-owned
    pathnames buildQueryHandleUrl refuses at mint. The decode
    shares it (single source of truth): a committed query route
    never has one of these pathnames, so the decode never widens
    past the mint. ponytail: deliberately NOT legacyRouteShaped -
    a genuine destination path /zl/<b64u> is mintable under a
    non-zl prefix and must stay decodable. */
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

/* #633: a zlNavh param that MAC-verifies to an origin-only payload is
   engine vocabulary, live OR expired. #558 stripped live tokens only,
   so a token past NAVH_TTL_MS (120 s) that still rode a re-minted
   destination was kept as an "impostor" and stacked one identical
   param per navigation cycle (the sign-in capture: three concatenated
   zlNavh tokens on one committed URL). Expired engine tokens are
   history, never site data; anything else (a page-authored impostor,
   a full-destination path-shape token) keeps the documented ride
   contract. */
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

/** A committed query-route URL -> its destination, or null. The
    token is the same origin-only NAVH payload (MAC-verified,
    TTL-bound); the committed path and the cleaned search are the
    real destination tail. Only the component that MAC-verifies is
    removed from the search: every other param byte survives,
    including page-authored zlNavh impostors. Fail-closed: a garbage
    token decodes to null; an expired origin-only token decodes to
    null unless the caller opts into expired recovery (the #633
    Referer seam, the #385 trust - committed decode stays live-only). */
export function decodeQueryHandle(u: URL, opts?: {expired?: boolean}): { destination: string; rootClientId?: string } | null {
  /* Route-shaped pathname: a page-copied zlNavh impostor, never a
     committed query route (the mint refuses these pathnames).
     The path-shape decoders own the URL; without this gate the
     query arm resolved /zl/<keyed> + copied search into
     <origin>/zl/<keyed> and the upstream 404ed (Google gen_204). */
  if (queryHandlePathShaped(u.pathname)) return null;
  const raw = u.search.startsWith("?") ? u.search.slice(1) : u.search;
  if (raw === "") return null;
  const parts = raw.split("&");
  const head = NAVQ_PARAM + "=";
  /* #558: every MAC-verifying occurrence is an engine token, never
     site data - the re-mint loop (a decoded destination search that
     still carried a live token got a fresh one appended at the next
     commit) stacked one identical zlNavh per navigation cycle when
     only the first occurrence was stripped. All verifying tokens
     leave the cleaned search; page-authored impostors fail the MAC
     by definition and keep riding untouched, the documented
     contract. */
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
    /* Origin-only payload only: a full-destination token pasted into
       the search by a page is a path-shape NAVH token, not a
       committed query route. Fail closed; the NAVH path shape owns
       those tokens. */
    let live = false;
    if (typeof o === "string") {
      try {
        live = new URL(o).origin === o;
      } catch {
        live = false;
      }
    }
    if (!live) {
      /* a page-authored impostor, or a full-destination NAVH token:
         never a committed query-route token. #633: an expired
         origin-only token is engine history - it never rides the
         destination (the stacking loop) and never becomes the origin
         (the live token names the page). */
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
  /* #410: builder-escaped surplus leading slashes restore to the
     real "//" pathname, the NAVH decode contract. */
  /* #708: the committed path can carry a #101 prel tail - the
     navguard token arm mints
     <real path>/__zl_prel__/<encodeURIComponent(input)> for a
     query-shape parent - and the raw pathname compose used to ship
     the tail upstream verbatim (the bscframe ghost 404 class). Peel
     the tail, bounded, the decodeNavHandlePath contract, and resolve
     it against the peeled parent: a root-relative input anchors at
     the token-named origin, a relative input keeps document
     semantics. The peeled input carries its own query (the mint
     encoded it); the cleaned search was the plain-parent contract,
     so it stays with the plain-parent branch only. */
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
  /* a stack deeper than four, or a peel that cannot decode, is the
     honest null, never a guess */
  if (cur.indexOf(NAVP + "/") >= 0) return null;
  try {
    /* decodePrel parity: the peeled input can itself be a plaintext
       route (a page-authored /prefix/ input the guard minted);
       a decodable route wins, a non-route falls to the resolve */
    if (cur.startsWith(currentPrefix())) {
      const r = decodePath(cur) ?? recoverPath(cur);
      if (r && (r.startsWith("http://") || r.startsWith("https://")))
        return { destination: r, rootClientId: root };
    }
    const dest = new URL(cur, origin + parentPath);
    /* the input binds to the token-named origin: an absolute
       impostor tail decoded out of the body fails closed */
    if (dest.origin !== origin) return null;
    return { destination: dest.href, rootClientId: root };
  } catch {
    return null;
  }
}

/** #611: the minted browsing-context handle shapes. True only for the
    two shapes the engine's own navigation machinery commits for a
    browsing-context navigation: a NAVH handle route (the host-minted
    initial navigation) or a committed query route (a MAC-verified
    zlNavh token; the navguard re-drive and the #385 re-mint land
    here). False for every genuine subframe serve: the rewriter
    commits subframe srcs to prefix routes and decodeQueryHandle
    fails closed on route-shaped pathnames. The legacy marker fallback
    and the prel tail stay excluded on purpose: their committed
    clients are ambiguous between a mint-failed pane navigation and
    a runtime subframe assignment, and the surface stamp fails
    closed. */
export function handleRouteShaped(u: URL): boolean {
  if (u.pathname.startsWith(NAVH + "/")) return true;
  return decodeQueryHandle(u) !== null;
}

/** #410 (#202 parity): a committed query-route path escapes a surplus
    leading-slash run into "%2F" bytes so it never opens "//" (a host
    assignment would resolve it protocol-relative); the decode is the
    exact inverse. The same trade as the NAVH shape: a genuine
    "%2F"-initial destination path decodes to "//". */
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

/** Mint the query-shape handle URL: <real path>?<real
    query>[&]zlNavh=<origin-only token>, the hash riding the committed
    URL only (the destination keeps none, matching buildNavHandleUrl).
    Refuses the engine's own path vocabulary (assets, the route
    prefix, the NAV/NAVH/NAVP markers, the wisp and extension roots):
    a committed URL that collides with an engine-internal path would
    be served by the engine, not the proxy, so the mint fails and
    the caller keeps the NAVH form. Null = no route key or a
    non-mintable destination, the same contract as buildNavHandleUrl. */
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
  /* #558: the mint never re-emits a committed URL whose search still
     carries a live engine token - a destination that rode through a
     decode (the stacked-handle loop) gets every origin-only
     MAC-verifying zlNavh param stripped here, so the fresh append can
     never stack. The strip is raw (no URLSearchParams re-encode), so
     the search round-trips byte-faithfully; impostor values fail the
     MAC by definition and keep riding, the documented contract. */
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
    /* #633: an expired origin-only token is engine history too - the
       mint strips it with the live ones (#558), so a destination that
       rode through a decode can never re-stack one identical zlNavh
       per navigation cycle. An impostor or a full-destination token
       keeps the documented ride contract. */
    if (navqEngineOrigin(part.slice(head.length)) === null) kept.push(part);
  }
  const search =
    kept.length === 0
      ? "?" + head + token
      : "?" + kept.join("&") + "&" + head + token;
  /* #410: the committed path never opens "//" (protocol-relative on
     host assignment); the decode restores the real pathname. */
  return escapeLeadingSlashes(u.pathname) + search + u.hash;
}

/*/* ---- stored nav handle (#714 run-25 conviction, #728 residual) ----
   The committed URL stays the CLEAN real path+query; the origin-only MAC
   handle lives in the SW's nav store (navstore.ts) instead of the
   page-visible query string, so native location reads (LegacyUnforgeable,
   #418) and same-origin child realms (the /_/bscframe BotGuard frame
   reading parent.location.href) never observe the token. */

/** Engine-owned mint route: /zlsw/navset?h=<token>&u=<b64u clean tail>.
   Shell/page navigations land here; the SW answers one same-origin 302
   to the clean tail and records the handle token in its nav store
   (navstore.ts) keyed by client + committed path/search. Never a
   committed URL, so it is exempt from the queryHandlePathShaped mint
   refusal. */
export const NAVSET_PATH = "/zlsw/navset";

/** Raw search -> one param's raw value, or null. Raw on purpose (no
    URLSearchParams re-encode), same contract as queryHandleToken. */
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

/** Raw search with every engine token stripped: live AND expired
   origin-only MAC-verifying zlNavh params leave (the #558/#633 contract);
   page-authored impostors fail the MAC and keep riding. */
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

/** The clean committed tail of a destination: real path + real query
   (engine tokens stripped) + hash, NO handle param. This is what the
   browser commits under stored-handle transport, so location.pathname/search
   read natively and no token is page-visible. Same mint refusal as
   buildQueryHandleUrl. */
export function cleanCommitTail(dest: string): string | null {
  let u: URL;
  try { u = new URL(dest); } catch { return null; }
  if (queryHandlePathShaped(u.pathname)) return null;
  const kept = stripEngineNavq(u.search.startsWith("?") ? u.search.slice(1) : u.search);
  const search = kept.length === 0 ? "" : "?" + kept.join("&");
  return escapeLeadingSlashes(u.pathname) + search + u.hash;
}

/** Mint the navset route for a destination: { url, token }. The shell or
   page navigates to url; the SW 302s to the clean tail and records the
   token in its nav store. Null = no route key or a non-mintable
   destination (same contract as buildQueryHandleUrl). */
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

/*/** A stored-handle decode for a clean committed URL: the token comes
   from the SW's nav store (navstore.ts; Chromium never exposes the
   Cookie header to a SW fetch handler, so a cookie transport is
   unreadable there), the destination is the token's origin + the
   committed path + the cleaned search. Same fail-closed rules as
   decodeQueryHandle (route-shaped pathnames refuse, impostors never
   verify). opts.expired recovers derived context (#633 trust); the
   committed decode stays live-only. */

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

/** Keyed per-origin site identity (#32 hardening on #55's key): a
    SipHash MAC of the origin under the route key, domain 4 (disjoint
    from the route-token domains 1-3), so the page-held storage id is
    not dictionary-reversible the way the fnv1a fallback is. Null =
    no route key = the legacy fnv1a token. */
export function keyedSiteToken(origin: string): string | null {
  if (!routeKey) return null;
  return b64uEncode(destMac(routeKey, ENC.encode(origin), 4));
}

/** Engine path -> decoded tail bytes (query and fragment stripped), or
    null when the path is not an engine route or the tail is not
    base64url. Shared by decodePath and looksKeyedToken so the two can
    never disagree about what a tail is. */
/* Anchored: an engine route always STARTS with the prefix. A path
   that merely contains the prefix mid-way (a page asset, a page-
   built pushState path) must decode to nothing here; recovering a
   token out of a hostile tail is recoverPath's job, behind its
   keyed gates. */
function tailBytes(path: string): Uint8Array | null {
  if (!path.startsWith(prefix)) return null;
  return b64uDecode(path.slice(prefix.length).split(/[?#]/)[0]);
}

/** Shape-only check: does an engine path's tail look like a v1 keyed
    token (0x01 lead, at least the 17 header bytes)? Needs no key, so
    the SW can tell a route minted under a key it no longer holds (a
    rotated key strands every old route) from a plain bad tail in its
    404 reason. Not a security decision: only keyedDecode's MAC check
    decides what actually decodes. */
export function looksKeyedToken(path: string): boolean {
  const bytes = tailBytes(path);
  return !!bytes && bytes.length >= 17 && bytes[0] === 1;
}

/** Engine-local path -> destination URL, or null if not ours. Dual
    decode: a v1 keyed token decodes with any key in the decode
    history (newest first) and fails closed when none match; legacy
    tails always decode, so routes minted before the key existed keep
    working. */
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
  /* #73: the legacy branch fails closed exactly like keyedDecode -
     the engine routes http(s) destinations only, so anything else
     is not a valid destination. Strict UTF-8 too: the lossy decoder
     handed back a replacement-character string for garbage tails. */
  let dest: string;
  try {
    dest = DEC_STRICT.decode(bytes);
  } catch {
    return null;
  }
  return /^https?:\/\//.test(dest) ? dest : null;
}

/** Recover a concatenated route tail (the URL-literal gap). The JS
    literal pass mints a keyed route for any string literal that
    looks like an absolute URL, but a literal can be a FRAGMENT the
    page later completes by string concatenation ("https://x" +
    "cdn.example/img.gif"): the minted token ends up with plaintext
    appended after it, and decodePath rejects the whole tail. Retry
    every prefix length as a standalone keyed token and accept only a
    MAC-verified decode; the remainder joins the decoded destination
    verbatim. Legacy tails are refused: without a MAC, a short prefix
    decodes to anything and false positives are certain.

    Hostile-tail hardening: b64u is a bit stream, so one decode of
    the valid-char prefix yields the byte prefix that every shorter
    L decodes to, and the token IV (bytes 1..17) is identical for
    every L. One keystream block per key decrypts the first body
    bytes; unless they read "http://" or "https://" the key is wrong
    and the tail dies in O(1) - the old per-L rescan was O(tail^2)
    with a per-byte SipHash and could freeze the shared worker for
    seconds on one crafted request. Only a key that passes the gate
    pays for the per-L MAC scan, which is token-sized, not
    tail-sized. ponytail: the gate is 56 bits, but reaching the MAC
    scan without the SW-realm key is the attacker's problem, and a
    key that passes the gate is by definition the minting key. */
export function recoverPath(path: string): string | null {
  const out = recoverPathFrom(path, path.indexOf(prefix), prefix);
  if (out) return out;
  /* #684: a path-preserving split route minted under the reserved
     legacy "zl" segment (the same rule decodeLegacyRoute applies to
     two-segment routes, #428/#113) must decode under ANY configured
     prefix. Without this retry a script-src split route minted while
     the prefix was "/zl/" strands when the boot configures "/j/":
     the request falls to the relative-recovery seam, resolves against
     the page's virtual origin and leaves for the WRONG host
     (https://<page-host>/zl/<token>/...) - the subresource-serve
     stall class, never a decodable route. MAC-gated like every decode:
     a foreign key or garbage tail still fails closed to null. */
  if (prefix !== "/zl/") return recoverPathFrom(path, path.indexOf("/zl/"), "/zl/");
  return null;
}

/** recoverPath's decode attempt at one prefix position. i < 0 (the
    prefix is absent) is a plain miss. */
function recoverPathFrom(path: string, i: number, seg: string): string | null {
  if (i < 0) return null;
  const tail = path.slice(i + seg.length).split(/[?#]/)[0];
  if (tail.length < 23 || tail.length > 2048) return null;
  // The appended plaintext can carry non-b64u chars ("/", ".", ":");
  // decode only up to the first one - every candidate L sits before
  // it, and a shorter decode is byte-identical to the old per-L one.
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
    // Full decrypt once, one keystream block per 8 body bytes.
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

/** #751: recover a runtime origin-join of the engine's own absolute
    route URL. The rewriter emits keyed split routes for URL-valued
    string literals as ABSOLUTE engine URLs (origin + prefix + token +
    verbatim tail), and page JS that reads such a literal at runtime
    (Discord's window.GLOBAL_ENV.API_ENDPOINT) joins it with its own
    location.origin plus a slash, so the request path carries
    "/https://<authority>/zl/<token>/<tail>". Two shapes recover: the
    join head (no honest site path starts with a scheme) with the
    route embedded after the glued authority, and a bare engine route
    (the absolute literal fetched verbatim through a foreign origin).
    Both decode through the ordinary MAC-verified decodePath/recoverPath:
    a tail no held key verifies returns null and the caller keeps its
    native behavior - fail closed. The glued authority is never
    trusted: the MAC on the token is the only gate. Pure: callers own
    the request policy around it. */
export function recoverJoinedPath(path: string): string | null {
  if (isEnginePath(path)) return decodePath(path) ?? recoverPath(path);
  if (!/^\/https?:\/\/[^\/]/.test(path)) return null;
  return recoverPath(path);
}

/** #755: recover a SCHEME-glued origin-join. Page JS that builds
    "https://" + location.origin + <rewritten route path> (Discord's
    /api/v9/experiments class) makes the URL parser split the request
    as host "https" (or "http") and pathname "//<engine authority>/...",
    so the request arrives at the foreign arm looking like a foreign
    URL whose host is a scheme name, and the plain foreign fallback
    ships the garbage to the transport (SSL error 35 against host
    "http"). The inner URL is host + ":" + pathname; only an
    engine-shaped inner path with a MAC-verified route decodes, the
    same trust model as recoverJoinedPath (the glued authority is
    never trusted, the token MAC is the only gate). Fail closed on
    every other shape. */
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

/** #113: a legacy route minted under a prefix this worker has not
    configured yet (a cold start, before the boot config lands) is
    invisible to decodePath, which knows only the configured prefix,
    so it reaches the escape seam instead of the route decode. The
    tail still names a real page: accept a two-segment path whose
    first segment is the configured prefix or the reserved legacy
    "zl" segment (host routes like /r/ are never captured), decode
    keyed tails only with a held route key (#428: the worker owns its
    key history, so its own mints must not strand at this seam;
    unknown keys still fail closed), and bind the payload to http(s)
    like every other decode. */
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
    /* #428: a keyed tail under the reserved "zl" segment (or the
       configured one) is this deployment's own mint, and the worker
       holds its full key history (the routeReady restore, #55), so
       try every held key instead of stranding the route at the
       escape seam - a worker whose configured prefix has not landed
       yet (a restart ahead of the config re-push, a cold start) must
       still decode the routes this deployment minted under /zl/.
       Foreign-key and garbage tails fail the MAC and stay null:
       fail-closed unchanged. */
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

/** #389: the mintable route shape without decoding - two segments, a
    b64url tail, and the first segment is the configured prefix or the
    reserved legacy "zl" segment. The fetch handler fails closed on a
    route-shaped path no held key decodes: the origin can never answer
    an engine route, and a proxy host answers /zl/ with a misleading
    503 ("Engine offline") that blames a live engine. */
export function legacyRouteShaped(path: string): boolean {
  const m = /^\/([^/]+)\/([A-Za-z0-9_-]+)$/.exec(path);
  if (!m) return false;
  const seg = m[1];
  return prefix === "/" + seg + "/" || seg === "zl";
}

/** Schemes the engine never routes: the browser owns blob:, data: and
    about: natively (createObjectURL media, blob workers, generated
    downloads, data: documents). The SW fetch handler passes these
    through before any route decoding (1.5 Silicide regression anchor). */
export function isOpaqueUrl(u: URL): boolean {
  return u.protocol !== "http:" && u.protocol !== "https:";
}

/** Request destinations whose script responses get the worker
    prelude prepended (classic + shared workers; service-worker
    scripts are never intercepted by another SW, by browser rules). */
export function isWorkerDestination(d: string): boolean {
  return d === "worker" || d === "sharedworker";
}

/** Same-origin paths the engine serves itself and must never route or
    reroute (finding 3: the referrer fallback must not capture them).
    Mirrors the dist path gate in app/scripts/check-dist-paths.mjs. */
export function isEngineAsset(path: string): boolean {
  /* #740/#299 regression guard: the engine bundle mount lives under
     /zlsw/ on the split-origin deployment ("/devtools.html" is a 404
     there; the live paths are /zlsw/devtools.html, /zlsw/sw.js, ...).
     Without this arm a fresh top-level load of any /zlsw/* page fell
     through the root-level asset list, got classified as a bare
     content URL by the #299 stray recapture / the request passthrough
     gate, and the host-only control plane (zl:config et al.) fail-closed
     for that tab. */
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
    /* #595: the wisp-wasm crate stays built and unit-tested by the
       CI wasm job, but no app/src module imports it, so its bundle
       files are neither served nor engine assets. The gate re-adds
       both paths together with the bundle files if the transport
       ever wires the crate in. */
    default:
      return false;
  }
}

/** True when the path belongs to an engine-owned surface that must
    never be rerouted or recaptured: engine assets (above), the
    nav-guard markers (/__zl_* covers NAV /__zl_nav__, NAVH
    /__zl_navh__, NAVP /__zl_prel__ and every other marker), the /zlsw
    mount (navset, register, devtools), the /zl-* extension and
    content-script routes, the libcurl asset mount, the active route
    prefix with ANY tail (a malformed route tail like /j/@@ must reach
    the fail-closed route handler, not a recapture guard), and the
    reserved legacy "zl" segment. This lives in codec (chunked out of
    the sw.js bundle) on purpose: the CI SUBPATH gate greps dist/sw.js
    for quoted origin-root asset literals, and this module's literals
    are safe in the codec.js chunk. Mirrors navExcluded's path rules
    minus its page-realm-only scheme/protocol-relative arms. */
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

/** Peel nested engine routes: older dists rewrapped bound routes on
    every rewrite pass, so a decoded destination can itself be an
    engine route on any host (the live Google 404 chain was 4+ layers
    deep). Iterates until the current value stops looking like an
    engine route, bounded to 8 hops. Non-route input is returned
    unchanged; undecodable tail routes return the last decodable
    value, never null. Mirrors unwrap_engine_route in config.rs. */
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

/** Recover the real home of an escaped same-origin fetch (finding 3).
    A rewritten page is served from an engine route; a fetch that
    escapes to the engine origin (relative URL the page could not know
    was wrong) is rerouted against the origin of the page's own
    destination, recovered from the request referrer. Returns the
    recovered absolute URL, or null when the referrer is not a decodable
    engine route. Compat fallback only since #33: the requesting
    client's virtual context resolves first. */
export function referrerDest(referrer: string, path: string): string | null {
  let ref: URL;
  try {
    ref = new URL(referrer);
  } catch {
    return null;
  }
  let pageDest = isEnginePath(ref.pathname) ? decodePath(ref.pathname) : null;
  /* #425: the navguard popup marker (/__zl_nav__/<b64u of the full
     destination>) is an engine route too - decodeClientUrl resolves it,
     so a referrer from a page parked on the marker must resolve here
     as well instead of stranding. Fail closed on a garbage or
     non-http(s) payload, never a guess. */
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
  /* #708 reopened (the bare-src bscframe class, live on pin 211): a
     query-shape committed page (real path + zlNavh in the search)
     names its home here too. A subframe navigation whose src escaped
     unrewritten (Google's botguard <iframe src="/_/bscframe">) arrives
     context-less: parser-initiated navigations carry no context-bearing
     client id, and the referrer's pathname is the bare committed path,
     not an engine route - the only engine fact left is the referrer
     itself, the parent's committed query handle. decodeQueryHandle is
     MAC-verified and live-token-only, refuses engine-shaped pathnames
     (the path arms above own those), peels any prel tail on the
     referrer's own path, and strips the token from the resolved home;
     impostors and wrong-key tokens decode to nothing, so the arm
     grants no reach the marker arm does not (#425 trust). */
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
    // Resolve against the page's full URL, not just its origin: a
    // directory-relative tail ("img/x.png" from /a/b/page.html) must
    // land in the page's directory. Absolute paths (leading "/")
    // still resolve to the origin root, unchanged.
    return new URL(path, home).href;
  } catch {
    return null;
  }
}

/** Anubis pass-challenge redir repair (the #52 challenge-handoff gap
    the server-side deployments close in their own proxy): the engine
    rewriter maps the challenge page's return URL literal into an
    engine route, so the pass-challenge request carries redir
    pointing at the engine origin - and the upstream deployment
    rejects a redirect target outside its allowlist
    (redirect_domain_not_allowed), so verification fails after the
    challenge completes. When redir is a decodable engine route
    (keyed or legacy, as a bare route path or as an absolute engine-origin URL the way anubis >= 1.26 emits it from window.location.href), rebuild the query with the plaintext upstream
    page URL so the challenge can finish; the response redirect chain
    maps the hop back to an engine route through the ordinary
    pipeline. Returns the fixed absolute URL, or null when redir is
    absent or not repairable. #258: a redir that is an absolute
    engine-ORIGIN URL with no decodable route (anubis >= 1.26 emits
    window.location.href, and a root-page challenge resolves to the
    bare engine origin) is repaired against the challenge page's
    virtual home: the requesting client's context origin (the
    post-redirect final destination), else the navh handle the
    request itself rides. */
/* #258: the challenge page's virtual home for the bare engine-origin
   redir repair: the requesting client's context origin when the
   caller has one (the post-redirect final destination the engine
   established for the challenge page), else the origin minted into
   the navh handle the request itself rides. Null = no home, no
   repair. */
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
  /* anubis >= 1.26 builds redir from window.location.href, so the
     challenge page hands the browser an ABSOLUTE engine URL, not the
     bare route path older deployments emitted. Both shapes name the
     same engine route: accept the absolute form only on the engine
     origin (a foreign origin's route is not ours to decode). */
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
  /* The live startpage case (anubis 1.26.4, 2026-10-10): the
     embedder's initial navigations ride navh handles, so the
     frame's real location - the URL anubis echoes into redir - is
     the handle URL, not a /zl/ route. decodePath does not decode
     handles (their keyed tag and TTL are their own); decode the
     handle with its own decoder. */
  let decoded: string | null;
  if (path.startsWith(NAVH + "/")) {
    /* #144: the handle URL carries the real path after the token (the
       real query is the route query, tailQuery above); resolve the
       token plus tail back to the full destination. */
    decoded = decodeNavHandlePath(path.slice(NAVH.length + 1));
  } else if (isEnginePath(path)) {
    decoded = decodePath(path);
  } else {
    decoded = null;
  }
  /* #258: anubis >= 1.26 emits redir as the absolute challenge-page
     location whenever the page URL does not start with the
     deployment's public URL - through the engine that is an
     engine-origin URL whose path is the page-authored return path
     ("/" on a root-page challenge, the live startpage case), not a
     decodable route. Unproxied, that same path resolves against the
     challenge page's own origin; repair it against the frame's
     virtual home - the requesting client's established context (the
     post-redirect final destination), else the navh handle the
     request itself rides. */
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
        /* an unbuildable pair falls through to the honest null */
      }
    }
  }
  if (!decoded || !(decoded.startsWith("http://") || decoded.startsWith("https://"))) return null;
  const out = new URL(dest);
  out.searchParams.set("redir", tailQuery ? decoded + "?" + tailQuery : decoded);
  return out.href;
}

