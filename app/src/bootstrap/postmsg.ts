
import { NativeURL } from "./anchorshim";
type AnyRecord = Record<string, any>;


const childProxies = new WeakMap<object, AnyRecord>();
const SLOT = "__zlCP";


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
  
  const stashless = typeof c.__zlNativePM !== "function" && typeof c.__zlVO !== "string";
  let np: ((...a: unknown[]) => void) | undefined;
  try {
    np = c.__zlNativePM;
    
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


const stashlessMinted = new Map<string, AnyRecord>();


export function onlyStashlessProxy(real: string): AnyRecord | undefined {
  return stashlessMinted.size === 1 ? stashlessMinted.get(real) : undefined;
}


export function childProxyByFrame(w: AnyRecord, real: string, src: unknown): AnyRecord | undefined {
  const hit = childProxyOf(src, real);
  if (hit) return hit;
  try {
    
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


function foreignOrigin(t: unknown, real: string): string {
  if (typeof t !== "string" || t === "*" || t === "/" || t === real) return "";
  try {
    const o = new NativeURL(t).origin;
    return o === real ? "" : o;
  } catch {
    return "";
  }
}


function senderPm(
  target: AnyRecord,
  native: (...a: unknown[]) => void,
  real: string,
): (msg: unknown, a2: unknown, a3: unknown) => void {
  
  const resolve = (origin: string | undefined, hasPorts: boolean): string | undefined | null => {
    let to = origin;
    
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
      
      return d && !d.configurable ? v : (v as (...a: unknown[]) => unknown).bind(t);
    },
    
    set(t: AnyRecord, p: string | symbol, v: unknown): boolean {
      return Reflect.set(t, p, v, t);
    },
  });
}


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


const pmPatched = new WeakSet<object>();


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


function applyChildWindowShim(w: AnyRecord, real: string, rawIdentity = false): void {
  const wrap = (child: unknown): unknown => {
    const c = child as AnyRecord | null;
    if (!c || typeof c !== "object") return child;
    if (rawIdentity) {
      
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


export function applySenderShim(w: AnyRecord, rawIdentity = false): void {
  let real = "";
  try {
    real = (w.location as Location | undefined)?.origin ?? "";
  } catch {
    return;
  }
  if (!real) return;
  
  applyChildWindowShim(w, real, rawIdentity);
  if (rawIdentity) {
    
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
  
  try {
    Object.defineProperty(w, "__zlNativePM", {
      value: native,
      configurable: true,
    });
  } catch {
    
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
    
    const origin = typeof a2 === "string" ? a2 : typeof a3 === "string" ? a3 : undefined;
    const want = foreignOrigin(origin, real);
    if (want) {
      
      const vo = w.__zlVO;
      if (typeof vo === "string" && vo && want !== vo) return;
      const ports = typeof a2 === "string" ? a3 : a2;
      if (Array.isArray(ports)) native.call(w, args[0], real, ports);
      else native.call(w, args[0], real);
      return;
    }
    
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
  
  applySenderShim(w, rawIdentity);
}
