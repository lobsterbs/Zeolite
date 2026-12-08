

import { swc } from "./siteid";
import { childProxyByFrame, onlyStashlessProxy, patchRawChildPm } from "./postmsg";


const frameVOs = new Map<string, string>();
const frameVORoutes = new Map<string, string>();
const FRAME_VO_CAP = 256;

function noteFrameVO(keys: unknown, vo: unknown, voRoute: unknown): void {
  if (!Array.isArray(keys) || typeof vo !== "string" || !vo) return;
  for (const k of keys) {
    if (typeof k !== "string" || !k) continue;
    if (frameVOs.size >= FRAME_VO_CAP && !frameVOs.has(k)) {
      frameVOs.clear();
      frameVORoutes.clear();
    }
    frameVOs.set(k, vo);
    if (typeof voRoute === "string" && voRoute) frameVORoutes.set(k, voRoute);
  }
}

export function applyVirtualOrigin(w: Record<string, unknown>): void {
  const ctl = swc();
  if (!ctl) return;
  
  let rawIdentity = false;
  try {
    rawIdentity = (w as { __ZL?: { rawFrame?: string } }).__ZL?.rawFrame === "on";
  } catch {
    rawIdentity = false;
  }
  let real = "";
  try {
    real = (w.location as Location | undefined)?.origin ?? "";
  } catch {
    return;
  }
  if (!real) return;

  /* ---- marker: this realm's own virtual origin ------------------ */
  const ch = new MessageChannel();
  ch.port1.onmessage = (ev) => {
    const vo = (ev.data as { vo?: unknown }).vo;
    if (typeof vo !== "string" || !vo) return;
    try {
      Object.defineProperty(w, "__zlVO", { value: vo, configurable: true });
    } catch {
      
    }
  };
  try {
    ctl.postMessage({ type: "zl:getVirtualOrigin" }, [ch.port2]);
  } catch {
    return; // no channel: no marker, and no filter to feed
  }

  
  try {
    const sw = (navigator as { serviceWorker?: ServiceWorkerContainer }).serviceWorker;
    sw?.addEventListener("message", (ev: MessageEvent) => {
      const d = ev.data as { type?: unknown; keys?: unknown; vo?: unknown; voRoute?: unknown } | null;
      if (d && d.type === "zl:frameVO") noteFrameVO(d.keys, d.vo, d.voRoute);
    });
  } catch {
    
  }

  /* ---- filter: re-label engine-origin message event sources ------ */
  const relabel = (ev: unknown): unknown => {
    const e = ev as { origin?: unknown; source?: unknown };
    if (!e || e.origin !== real) return ev;
    
    const src = e.source;
    
    if (src && typeof src === "object" && (src as object) !== (w as object)) {
      try {
        if (typeof (src as Record<string, unknown>).__zlNativePM !== "function") {
          patchRawChildPm(src as Record<string, unknown>, real);
        }
      } catch { /* cross-origin: skip */ }
      
      if (!rawIdentity) {
        const px = childProxyByFrame(w, real, src);
        if (px) {
          try {
            Object.defineProperty(e, "source", { get: () => px, configurable: true });
          } catch {
            /* not redefinable: the listener sees the raw window */
          }
        }
      }
    }
    
    const own = (w as Record<string, unknown>).__zlVO;
    let svo: unknown;
    let href: string | undefined;
    if (src && typeof src === "object" && (src as object) !== (w as object)) {
      try {
        svo = (src as Record<string, unknown>).__zlVO;
      } catch {
        svo = undefined; /* cross-origin sender: keep engine origin */
      }
      try {
        href = ((src as { location?: Location }).location as Location | undefined)?.href;
      } catch {
        href = undefined; /* opaque sender */
      }
      if ((typeof svo !== "string" || !svo) && href) {
        
        svo = frameVOs.get(href);
      }
    } else if (src && (src as object) === (w as object)) {
      
      let cand: string | null = null;
      let n = 0;
      for (const v of new Set(frameVOs.values())) {
        if (v !== own) {
          cand = v;
          n++;
        }
      }
      if (n === 1) {
        svo = cand;
        for (const [k, v] of frameVOs) {
          if (v === cand) {
            href = k;
            break;
          }
        }
        
        if (!rawIdentity) {
          const spx = onlyStashlessProxy(real);
          if (spx) {
            try {
              Object.defineProperty(e, "source", { get: () => spx, configurable: true });
            } catch {
              /* not redefinable: the listener sees the raw window */
            }
          }
        }
      }
    }
    if (typeof svo === "string" && svo && svo !== own) {
      
      const label = (href && frameVORoutes.get(href)) || svo;
      try {
        Object.defineProperty(e, "origin", { get: () => label, configurable: true });
      } catch {
        /* not redefinable: the listener sees the engine origin */
      }
    }
    
    return ev;
  };

  const nativeAdd = (w.addEventListener as (...a: unknown[]) => unknown).bind(w);
  const nativeRemove = (w.removeEventListener as (...a: unknown[]) => unknown).bind(w);
  
  const fwd = new WeakMap<object, Map<boolean, (this: unknown, ev: unknown) => unknown>>();
  const capOf = (o: unknown): boolean =>
    !!o && (typeof o === "object" ? !!(o as { capture?: unknown }).capture : true);
  
  const isListener = (l: unknown): l is object =>
    typeof l === "function" ||
    (!!l && typeof (l as { handleEvent?: unknown }).handleEvent === "function");
  const addWrap = function (...a: unknown[]): unknown {
    if (a[0] === "message" && isListener(a[1])) {
      const orig = a[1] as object;
      const cap = capOf(a[2]);
      let byCap = fwd.get(orig);
      if (!byCap) {
        byCap = new Map();
        fwd.set(orig, byCap);
      }
      let f = byCap.get(cap);
      if (!f) {
        f = function (this: unknown, ev: unknown) {
          const r = relabel(ev);
          if (typeof orig === "function") (orig as (e: unknown) => unknown).call(this, r);
          else (orig as { handleEvent: (e: unknown) => unknown }).handleEvent(r);
        };
        byCap.set(cap, f);
      }
      return nativeAdd(a[0], f, a[2]);
    }
    return nativeAdd(...a);
  };
  const remWrap = function (...a: unknown[]): unknown {
    const f =
      a[0] === "message" && isListener(a[1])
        ? fwd.get(a[1] as object)?.get(capOf(a[2]))
        : undefined;
    return nativeRemove(a[0], f ?? a[1], a[2]);
  };
  
  try {
    Object.defineProperty(w, "addEventListener", { value: addWrap, configurable: true });
    Object.defineProperty(w, "removeEventListener", { value: remWrap, configurable: true });
  } catch {
    /* read-only: listeners see the engine origin (documented) */
  }

  
  let onmsg: ((ev: unknown) => unknown) | null = null;
  try {
    Object.defineProperty(w, "onmessage", {
      configurable: true,
      enumerable: true,
      get: () => onmsg,
      set: (fn: unknown) => {
        onmsg =
          typeof fn === "function"
            ? (ev: unknown) => (fn as (e: unknown) => unknown).call(w, relabel(ev))
            : null;
      },
    });
  } catch {
    /* read-only: onmessage sees the engine origin (documented) */
  }
}
