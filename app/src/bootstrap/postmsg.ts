/* Same-site frame messaging repair (#128, #130, #131, #132). Every
   engine-routed document shares one real origin, so cross-frame calls name
   their target by VIRTUAL origin: the reCAPTCHA anchor calls
   parent.postMessage(msg, pageVO); the page answers via
   contentWindow.postMessage(msg, vo). Unproxied they match; proxied, the
   browser drops them. Provider-direct frames would restore the match but leak
   the user's IP (#32 class, ruled out), so frames stay engine-routed and the
   repair is sender-side:
   - own slot: a foreign targetOrigin is rewritten to the real engine origin,
     delivered natively in the standard order for every shape; other shapes
     replay the exact argument list, keeping native overload resolution (a bare
     legacy port call drops its ports on self-delivery, preserves them
     cross-frame, matching the unproxied browser; measured 2026-10-10).
   - parent half (#131): a child whose parent carries the stashed native
     (__zlNativePM) shadows window.parent with a Proxy whose postMessage
     executes the parent's native from the CHILD realm, so the browser stamps
     the genuine caller as ev.source.
   - child half (#132): contentWindow on the iframe/frame prototypes returns a
     cached Proxy whose postMessage executes the CHILD stashed native here, so
     parent->child calls land with ev.source = the parent. The cache is module
     scope (mintChildProxy, childProxyByFrame), so vorigin relabel gives a
     strict listener the SAME identity even when the event beats the first
     post-bootstrap read; parity drop: a parseable targetOrigin the recipient's
     __zlVO does not match is DROPPED (self-echo phantoms die here); marker
     pending or absent: deliver, never break on the race.
   Recipient-side, vorigin.ts re-labels ev.origin from ev.source's virtual
   origin, ev.source with the shared child proxy. Residual: window.top and
   window.frames[i] are LegacyUnforgeable; a top-path cross-realm call delivers
   with the top realm's source.
 */
import { NativeURL } from "./anchorshim";
type AnyRecord = Record<string, any>;

/* #132: the child-proxy cache. The slot hangs off the CHILD window
   itself (#533), keyed by the minting realm's origin string: every
   seam in one realm (the contentWindow getter, the vorigin relabel,
   window.parent) mints with that realm's origin, so all of them
   converge on the identical proxy for a given child no matter which
   module instance runs first. navguard guardChild applies this
   module's sender shim into a still-loading engine realm (the
   parent page's instance, before the child document's own
   bootstrap exists), and the realm's own bootstrap later runs a
   SECOND instance of this same module; a realm-keyed or module-scope
   cache minted two different proxies for one child (#533 probe: the
   parent instance's contentWindow getter handed out one proxy, the
   realm's own vorigin relabel presented the other, so strict
   ev.source === iframe.contentWindow checks failed in every nested
   engine frame). Keying by origin also keeps the two proxy families
   apart: a child realm's window.parent proxy of ITS parent is keyed
   by the child's origin, so an opaque inline realm (origin "null")
   and a real engine frame (engine origin) never share one proxy.
   A string key in the __zl* family: page-visible exactly like
   __zlVO and __zlNativePM (a documented honest marker) and
   non-enumerable so enumeration never lists it. This module map
   stays the honest fallback for a child that refuses the
   property. */
const childProxies = new WeakMap<object, AnyRecord>();
const SLOT = "__zlCP";

/* The cached child proxy minted for the given realm origin, or
   undefined. A child never minted keeps its raw window identity: a
   raw reference held by page code then still compares equal to the
   delivered ev.source. */
export function childProxyOf(child: unknown, real: string): AnyRecord | undefined {
  const c = child as AnyRecord | null;
  if (!c || typeof c !== "object") return undefined;
  let m: AnyRecord | undefined;
  try {
    m = c[SLOT] as AnyRecord | undefined;
  } catch {
    return childProxies.get(c); /* unreachable slot: the fallback map */
  }
  if (!m || typeof m.get !== "function") return childProxies.get(c);
  return m.get(real) as AnyRecord | undefined;
}

/* Mint (or fetch) the shared child proxy for a same-origin child
   carrying the stashed native. A cross-origin child throws on the
   property read and stays raw; a child without the stash (native
   or pre-bootstrap) stays raw too. Exported for vorigin relabel:
   an event can arrive before this realm ever read that sender
   through contentWindow, while the strict listener does a LIVE
   contentWindow read inside its own handler - both surfaces must
   converge on one proxy, so the first need mints it and every
   later read (getter or relabel) finds the same cache entry
   (#132 race). */
export function mintChildProxy(
  real: string,
  child: unknown,
): AnyRecord | undefined {
  const c = child as AnyRecord | null;
  if (!c || typeof c !== "object") return undefined;
  let m: AnyRecord | undefined;
  try {
    m = c[SLOT] as AnyRecord | undefined;
  } catch {
    return undefined; /* cross-origin child: raw identity */
  }
  if (!m || typeof m.get !== "function") {
    m = new Map<string, AnyRecord>();
    try {
      Object.defineProperty(c, SLOT, { value: m, configurable: true });
    } catch {
      m = undefined; /* sealed child: the per-instance fallback below */
    }
  }
  const cached = m ? (m.get(real) as AnyRecord | undefined) : childProxies.get(c);
  if (cached) return cached;
  /* #451: proxies minted for stashless verbatim children are remembered
     per realm origin, so the recipient relabel can present the same proxy
     as ev.source for that child's self-stamped events (see vorigin). */
  const stashless = typeof c.__zlNativePM !== "function" && typeof c.__zlVO !== "string";
  let np: ((...a: unknown[]) => void) | undefined;
  try {
    np = c.__zlNativePM;
    /* #451: a verbatim child realm (challenge frames serve with no
       bootstrap) has neither stash nor marker; its own current postMessage
       is native, and running it from this realm delivers with this realm
       as ev.source - the correct parent->child shape. Proxy it like a
       stashed child so page->frame calls rewrite a virtual targetOrigin
       instead of throwing on the raw window. A child carrying a marker
       but no stash stays raw (bootstrapped-shape identity, #132). */
    if (typeof np !== "function" && typeof c.__zlVO !== "string") {
      np = c.postMessage as ((...a: unknown[]) => void) | undefined;
    }
  } catch {
    return undefined; /* cross-origin child: raw identity */
  }
  if (typeof np !== "function") return undefined;
  const px = proxyOf(c, senderPm(c, np, real));
  if (m) m.set(real, px);
  else childProxies.set(c, px);
  if (stashless) {
    if (stashlessMinted.size >= 8) stashlessMinted.clear();
    stashlessMinted.set(real, px);
  }
  return px;
}

/* #451: the proxies minted for stashless verbatim children (challenge
   frames), per realm origin. The recipient relabel presents the sole one
   as ev.source for that child's self-stamped message events. */
const stashlessMinted = new Map<string, AnyRecord>();

/** The single minted stashless-child proxy for this realm origin, or
    undefined when zero or several exist (ambiguous: raw source stays). */
export function onlyStashlessProxy(real: string): AnyRecord | undefined {
  return stashlessMinted.size === 1 ? stashlessMinted.get(real) : undefined;
}

/* The shared proxy for a delivered event sender, only when the
   sender is one of THIS document frame children. Scoping keeps a
   parent or top-level sender raw (window.parent/top are not
   contentWindow reads). Reading el.contentWindow runs the
   shimmed getter, which populates the cache; the unwrapped
   compare then catches a stashed child, and a raw return means
   the child has no bootstrap yet and keeps its raw identity. */
export function childProxyByFrame(w: AnyRecord, real: string, src: unknown): AnyRecord | undefined {
  const hit = childProxyOf(src, real);
  if (hit) return hit;
  try {
    /* #451: challenge widgets (Turnstile) mount their frame inside a
       shadow root, so a flat querySelectorAll never sees it. Collect
       frames from the document and every open shadow root below it. */
    const seen = new Set<object>();
    const els: AnyRecord[] = [];
    const collect = (root: AnyRecord): void => {
      let frames: ArrayLike<AnyRecord>;
      let all: ArrayLike<AnyRecord>;
      try {
        frames = root.querySelectorAll("iframe,frame");
        all = root.querySelectorAll("*");
      } catch {
        return;
      }
      for (let i = 0; i < frames.length; i++) els.push(frames[i]);
      for (let i = 0; i < all.length; i++) {
        let sr: unknown;
        try {
          sr = all[i].shadowRoot;
        } catch {
          continue;
        }
        if (sr && typeof sr === "object" && !seen.has(sr)) {
          seen.add(sr);
          collect(sr as AnyRecord);
        }
      }
    };
    const doc = w.document as Document | undefined;
    if (!doc) return undefined;
    collect(doc as unknown as AnyRecord);
    for (const el of els) {
      try {
        /* A pre-bootstrap child reads raw here, and mint then
           returns undefined (no stash), so raw stays raw. */
        const cw = (el as AnyRecord).contentWindow as AnyRecord | undefined;
        if (cw && (cw.window as unknown) === src) return mintChildProxy(real, src);
      } catch {
        /* cross-origin frame element: skip */
      }
    }
  } catch {
    /* no document: raw stays raw */
  }
  return undefined;
}

/* The virtual origin a targetOrigin names when it differs from the
   real one, else "" (star, slash, real, malformed: the native handles
   those, including its own SyntaxError). */
function foreignOrigin(t: unknown, real: string): string {
  if (typeof t !== "string" || t === "*" || t === "/" || t === real) return "";
  try {
    const o = new NativeURL(t).origin;
    return o === real ? "" : o;
  } catch {
    return "";
  }
}

/* The sender-side delivery function shared by the parent half and
   the child half: normalize every call shape (standard order,
   legacy WebKit order, the bare legacy port call) into the
   standard order, apply the #132 parity drop, then run the
   recipient's stashed native so the incumbent realm is the
   CALLER's (ev.source = the genuine caller window). */
function senderPm(
  target: AnyRecord,
  native: (...a: unknown[]) => void,
  real: string,
): (msg: unknown, a2: unknown, a3: unknown) => void {
  /* The targetOrigin to deliver against, or null to drop the message. */
  const resolve = (origin: string | undefined, hasPorts: boolean): string | undefined | null => {
    let to = origin;
    /* #130 residual: the bare legacy port call carries no
       targetOrigin anywhere, so deliver against the real origin or
       Chromium's legacy overload drops the ports. */
    if (typeof origin !== "string" && hasPorts) to = real;
    const want = foreignOrigin(origin, real);
    if (want) {
      const vo = target.__zlVO;
      if (typeof vo === "string" && vo && want !== vo) return null; /* #132 parity: the real web drops this */
      to = real;
    }
    return to;
  };
  return function (msg, a2, a3) {
    /* Options form: postMessage(msg, { targetOrigin, transfer }). The
       transfer list lives in the options object, so keep it intact. */
    if (a2 && typeof a2 === "object" && !Array.isArray(a2)) {
      const opts = a2 as { targetOrigin?: unknown };
      const origin = typeof opts.targetOrigin === "string" ? opts.targetOrigin : undefined;
      const to = resolve(origin, false);
      if (to === null) return;
      native.call(target, msg, { ...opts, targetOrigin: to ?? "/" });
      return;
    }
    const origin = typeof a2 === "string" ? a2 : typeof a3 === "string" ? a3 : undefined;
    const to = resolve(origin, Array.isArray(a2));
    if (to === null) return;
    const ports = typeof a2 === "string" ? a3 : a2;
    if (Array.isArray(ports)) native.call(target, msg, to, ports);
    else native.call(target, msg, to);
  };
}

/* Transparent proxy for a target window: postMessage routes through
   the sender shim; other reads pass through, binding configurable
   functions (a non-configurable property must keep its exact
   identity through the proxy, and unforgeable members reject a
   proxy receiver anyway). */
function proxyOf(
  target: AnyRecord,
  pm: (msg: unknown, a2: unknown, a3: unknown) => void,
): AnyRecord {
  return new Proxy(target, {
    get(t: AnyRecord, p: string | symbol): unknown {
      if (p === "postMessage") return pm;
      const d = Reflect.getOwnPropertyDescriptor(t, p);
      const v = Reflect.get(t, p, t);
      if (typeof v !== "function") return v;
      /* Inherited natives brand-check their receiver, and this proxy is not
         a Window: an unbound EventTarget method called through it threw
         "Illegal invocation" and every guard attachment on a contentWindow
         read failed silently (navguard's click/auxclick, mint's pagehide).
         Own non-configurable functions keep raw identity. */
      return d && !d.configurable ? v : (v as (...a: unknown[]) => unknown).bind(t);
    },
    /* #745 pin 288: forward sets with the TARGET as receiver, mirroring
       the get trap's Reflect.get(t, p, t). The default proxy set uses
       the proxy itself as receiver, so a native accessor setter (e.g.
       Window name, as read through the shimmed contentWindow) threw
       'TypeError: Illegal invocation' where a real window accepts the
       write. */
    set(t: AnyRecord, p: string | symbol, v: unknown): boolean {
      return Reflect.set(t, p, v, t);
    },
  });
}

/* Options form postMessage(msg, { targetOrigin, transfer }): the same
   foreign-origin rewrite as the string forms. Returns the options to
   deliver with, null to drop (#132 parity, when `vo` is the recipient
   marker), or undefined when the call needs no rewrite. */
function rewriteOptions(
  a2: unknown,
  real: string,
  vo?: unknown,
): AnyRecord | null | undefined {
  if (!a2 || typeof a2 !== "object" || Array.isArray(a2)) return undefined;
  const o = a2 as { targetOrigin?: unknown };
  const want = foreignOrigin(o.targetOrigin, real);
  if (!want) return undefined;
  if (typeof vo === "string" && vo && want !== vo) return null;
  return { ...o, targetOrigin: real };
}

/* #451: a child realm served verbatim (challenge frames carry no
   bootstrap) has no stash, so mintChildProxy keeps it raw - and a raw
   window's native postMessage throws on a foreign (virtual) targetOrigin.
   Patch the raw child's own postMessage slot (same real origin, so the
   defineProperty is legal) to rewrite a foreign targetOrigin to the real
   engine origin; identity stays raw. */
const pmPatched = new WeakSet<object>();

/* Exported for vorigin: a relabeled event's raw source window also needs
   its postMessage slot patched, because page code commonly answers an
   incoming message by calling ev.source.postMessage (the raw window). */
export function patchRawChildPm(c: AnyRecord, real: string): void {
  if (pmPatched.has(c)) return;
  const native = c.postMessage as ((...a: unknown[]) => void) | undefined;
  if (typeof native !== "function") return;
  const wrapped = function (...args: unknown[]): void {
    const a2 = args[1];
    const a3 = args[2];
    const ro = rewriteOptions(a2, real);
    if (ro) {
      native.call(c, args[0], ro);
      return;
    }
    const origin = typeof a2 === "string" ? a2 : typeof a3 === "string" ? a3 : undefined;
    if (foreignOrigin(origin, real)) {
      const ports = typeof a2 === "string" ? a3 : a2;
      if (Array.isArray(ports)) native.call(c, args[0], real, ports);
      else native.call(c, args[0], real);
      return;
    }
    native.apply(c, args);
  };
  try {
    Object.defineProperty(c, "postMessage", { value: wrapped, configurable: true });
    pmPatched.add(c);
  } catch {
    /* sealed child: native messaging stays (documented gap) */
  }
}

/* #132 child half: shadow contentWindow on the iframe/frame
   prototypes so a parent messaging its child delivers from the
   PARENT realm (the unproxied shape). Cached per child window so
   identity holds across reads. A child without the stash (native,
   pre-bootstrap, cross-origin) keeps its raw window. */
function applyChildWindowShim(w: AnyRecord, real: string, rawIdentity = false): void {
  const wrap = (child: unknown): unknown => {
    const c = child as AnyRecord | null;
    if (!c || typeof c !== "object") return child;
    if (rawIdentity) {
      /* #714 gsign-b10: raw identity mode - return the REAL
         contentWindow (ScramJet's final state). The child's own
         postMessage slot carries the virtual-targetOrigin rewrite
         (its own bootstrap, or patchRawChildPm for a realm whose
         bootstrap has not landed yet), so delivery works without
         wrapping the window, and ev.source === contentWindow holds
         natively on both sides. */
      patchRawChildPm(c, real);
      return child;
    }
    const px = mintChildProxy(real, c);
    if (px) return px;
    patchRawChildPm(c, real);
    return child;
  };
  const shadow = (ctorName: string): void => {
    const proto = (w[ctorName] as AnyRecord | undefined)?.prototype as AnyRecord | undefined;
    if (!proto) return; /* no frames in this context (tests, workers) */
    const d = Object.getOwnPropertyDescriptor(proto, "contentWindow");
    if (!d || !d.configurable || typeof d.get !== "function") return;
    if ((d.get as AnyRecord).__zlCW) return; /* already ours */
    const orig = d.get as (this: AnyRecord) => unknown;
    const get = function (this: AnyRecord): unknown {
      try {
        return wrap(orig.call(this));
      } catch {
        return orig.call(this);
      }
    };
    (get as AnyRecord).__zlCW = 1;
    try {
      Object.defineProperty(proto, "contentWindow", { get, configurable: true });
    } catch {
      /* locked: the native getter stays */
    }
  };
  shadow("HTMLIFrameElement");
  shadow("HTMLFrameElement");
}

/* #131/#132: the sender-side halves. Runs in every engine realm
   (from applyPostMessage) and every guarded inline child realm
   (from navguard's guardChild). */
export function applySenderShim(w: AnyRecord, rawIdentity = false): void {
  let real = "";
  try {
    real = (w.location as Location | undefined)?.origin ?? "";
  } catch {
    return;
  }
  if (!real) return;
  /* The child half applies in every realm: any engine realm can be
     the parent of an iframe. */
  applyChildWindowShim(w, real, rawIdentity);
  if (rawIdentity) {
    /* #714 gsign-b10: raw identity mode - window.parent stays the
       native WindowProxy. The parent's own postMessage slot is
       wrapped by its own bootstrap, so a child call
       parent.postMessage(msg, virtualOrigin) rewrites through the
       parent's own wrapper, and ev.source === window.parent holds
       natively on both sides without a minted proxy. */
    return;
  }
  let pw: AnyRecord | undefined;
  let np: ((...a: unknown[]) => void) | undefined;
  try {
    pw = w.parent as AnyRecord | undefined;
    np = pw?.__zlNativePM as ((...a: unknown[]) => void) | undefined;
  } catch {
    return; /* cross-origin parent: access throws, native stays */
  }
  if (!pw || (pw as unknown) === (w as unknown)) return; /* top-level realm */
  if (typeof np !== "function") return; /* unpatched parent: native stays */
  const target = pw;
  try {
    Object.defineProperty(w, "parent", {
      /* mintChildProxy shares the child-proxies cache, so a
         listener comparing ev.source === window.parent sees the
         same object the relabel presents for a parent sender. */
      get: () => mintChildProxy(real, target) ?? target,
      configurable: true,
      enumerable: true,
    });
  } catch {
    /* parent refuses the shadow: native stays */
  }
}

export function applyPostMessage(w: AnyRecord, rawIdentity = false): void {
  const native = w.postMessage as ((...a: unknown[]) => void) | undefined;
  if (typeof native !== "function") return;
  let real = "";
  try {
    real = (w.location as Location | undefined)?.origin ?? "";
  } catch {
    return;
  }
  if (!real) return;
  /* #131: stash the native where a patched child can reach it before
     the wrapper takes the own slot. A sealed window keeps its native
     messaging (documented gap, same as the wrap failure below). */
  try {
    Object.defineProperty(w, "__zlNativePM", {
      value: native,
      configurable: true,
    });
  } catch {
    /* sealed: children of this realm keep the native parent path */
  }
  const wrapped = function (...args: unknown[]): void {
    const a2 = args[1];
    const a3 = args[2];
    const ro = rewriteOptions(a2, real, w.__zlVO);
    if (ro === null) return;
    if (ro) {
      native.call(w, args[0], ro);
      return;
    }
    /* Standard order: (msg, targetOrigin, transfer). Legacy WebKit
       order: (msg, transfer, targetOrigin). */
    const origin = typeof a2 === "string" ? a2 : typeof a3 === "string" ? a3 : undefined;
    const want = foreignOrigin(origin, real);
    if (want) {
      /* #132 parity: the unproxied browser drops a call whose
         targetOrigin does not match the recipient's origin; the
         marker still pending -> deliver (never break on the race).
         Otherwise deliver on the real origin so the browser provides
         ev.source and transfers the ports; the recipient's filter
         re-labels the event with the sender's virtual origin.
         Standard order regardless of the caller's shape. */
      const vo = w.__zlVO;
      if (typeof vo === "string" && vo && want !== vo) return;
      const ports = typeof a2 === "string" ? a3 : a2;
      if (Array.isArray(ports)) native.call(w, args[0], real, ports);
      else native.call(w, args[0], real);
      return;
    }
    /* Replay the caller's exact argument list so the native
       overload resolution sees the same call shape it would
       unproxied. The bare legacy port call postMessage(msg, [ports])
       keeps native semantics that way: the ports die on
       self-delivery and survive cross-frame (measured 2026-10-10
       against the unproxied widget), which is exactly the shape
       page code expects - re-emitting it in standard order would
       deliver phantom self-ports a first-match setup listener
       steals. */
    native.apply(w, args);
  };
  try {
    Object.defineProperty(w, "postMessage", {
      value: wrapped,
      configurable: true,
    });
  } catch {
    /* read-only: native messaging stays (documented gap) */
  }
  /* #131/#132: this realm's own calls get the sender-side halves
     (a no-op parent half for a top-level realm). #714 gsign-b10:
     raw-identity mode skips the minted-proxy halves; the raw
     child's own postMessage slot is patched instead. */
  applySenderShim(w, rawIdentity);
}
