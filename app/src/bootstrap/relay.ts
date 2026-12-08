

import { swShimApply } from "../swshim";
import { NativeURL } from "./anchorshim";
import { controlQuery } from "./controlquery";
import { swc } from "./siteid";


const isWrapper = (d: unknown): boolean =>
 !!d &&
 typeof d === "object" &&
 ((d as { zl?: unknown }).zl === "ws" || (d as { zl?: unknown }).zl === "mint");


export const tapChannel = (t: Worker | MessagePort): void => {
 const nativeAdd = t.addEventListener.bind(t) as (...a: unknown[]) => void;
 const nativeRemove = t.removeEventListener.bind(t) as (...a: unknown[]) => void;
 
 const wrapped = new WeakMap<object, Map<boolean, EventListener>>();
 const capOf = (o: unknown): boolean =>
  !!o && (typeof o === "object" ? !!(o as { capture?: unknown }).capture : true);
 let app: ((ev: MessageEvent) => unknown) | null = null;
 let delivery = false;
 const deliver = (ev: Event) => {
  if (app && !isWrapper((ev as MessageEvent).data)) {
   try {
    app.call(t, ev as MessageEvent);
   } catch { /* contained, like a native handler */ }
  }
 };
 Object.defineProperty(t, "onmessage", {
  configurable: true,
  enumerable: true,
  get: () => app,
  set: (fn: unknown) => {
   app = typeof fn === "function" ? (fn as (ev: MessageEvent) => unknown) : null;
   if (app && !delivery) {
    delivery = true;
    nativeAdd("message", deliver);
    const st = (t as { start?: () => void }).start;
    if (typeof st === "function") st.call(t);
   }
  },
 });
 
 const isListener = (l: unknown): l is object =>
  typeof l === "function" ||
  (!!l && typeof (l as { handleEvent?: unknown }).handleEvent === "function");
 const call = (l: object, ev: Event) =>
  typeof l === "function"
   ? (l as EventListener).call(t, ev)
   : (l as { handleEvent: (e: Event) => void }).handleEvent(ev);
 t.addEventListener = function (this: Worker | MessagePort, ...a: unknown[]) {
  if (a[0] === "message" && isListener(a[1])) {
   const orig = a[1] as object;
   const cap = capOf(a[2]);
   let byCap = wrapped.get(orig);
   if (!byCap) {
    byCap = new Map();
    wrapped.set(orig, byCap);
   }
   let fwd = byCap.get(cap);
   if (!fwd) {
    fwd = (ev: Event) => {
     if (isWrapper((ev as MessageEvent).data)) return;
     call(orig, ev);
    };
    byCap.set(cap, fwd);
   }
   return nativeAdd(a[0], fwd, a[2]);
  }
  return nativeAdd(...a);
 } as unknown as (...a: unknown[]) => void;
 t.removeEventListener = function (this: Worker | MessagePort, ...a: unknown[]) {
  const fwd =
   a[0] === "message" && isListener(a[1])
    ? wrapped.get(a[1] as object)?.get(capOf(a[2]))
    : undefined;
  return nativeRemove(a[0], fwd ?? a[1], a[2]);
 } as unknown as (...a: unknown[]) => void;
};


export const zlBwUrl = (origin: string, site: string, base: string): string =>
 origin + "/zl-bw/?c=" + encodeURIComponent(JSON.stringify({ s: site, b: base }));

export const zlBlobWrapSource = (kind: "classic" | "module", preludeUrl: string, text: string): string =>
 kind === "module"
  
  ? "import " + JSON.stringify(preludeUrl) + ";\n" + text +
    "\n;try{URL.revokeObjectURL(self.location.href)}catch{}"
  : "importScripts(" + JSON.stringify(preludeUrl) + ");\n" + text;

export const zlSyncBlobText = (u: string): string | null => {
 try {
  const x = new XMLHttpRequest();
  x.open("GET", u, false);
  x.send(null);
  return x.status === 200 && typeof x.responseText === "string" ? x.responseText : null;
 } catch {
  return null;
 }
};



let zlNatFetch: ((u: string, i?: unknown) => Promise<{ ok: boolean; text(): Promise<string> }>) | null = null;
export const zlBwSetFetchForTests = (f: unknown): void => {
 zlNatFetch =
  typeof f === "function"
   ? (f as (u: string, i?: unknown) => Promise<{ ok: boolean; text(): Promise<string> }>)
   : null;
};
const zlBwPreludeCache = new Map<string, string>();
const zlBwPreludeInflight = new Map<string, Promise<boolean>>();
const ZL_BW_PRELUDE_CAP = 4;
const zlBwPreludeStore = (preludeUrl: string, t: string): void => {
 if (zlBwPreludeCache.size >= ZL_BW_PRELUDE_CAP) zlBwPreludeCache.clear();
 zlBwPreludeCache.set(preludeUrl, t);
};
export const zlBwPreludeWarm = (preludeUrl: string): Promise<boolean> => {
 const hit = zlBwPreludeCache.get(preludeUrl);
 if (hit !== undefined) return Promise.resolve(true);
 const pend = zlBwPreludeInflight.get(preludeUrl);
 if (pend) return pend;
 const p = (async (): Promise<boolean> => {
  try {
   const f = zlNatFetch ?? (globalThis as unknown as { fetch?: unknown }).fetch;
   if (typeof f !== "function") return false;
   const r = await (f as (u: string, i?: unknown) => Promise<{ ok: boolean; text(): Promise<string> }>).call(
    globalThis,
    preludeUrl,
    { credentials: "same-origin", cache: "no-store" },
   );
   if (!r || !r.ok) return false;
   const t = await r.text();
   if (t.indexOf("__zlPreludeInit") < 0) return false;
   zlBwPreludeStore(preludeUrl, t);
   return true;
  } catch {
   return false;
  } finally {
   zlBwPreludeInflight.delete(preludeUrl);
  }
 })();
 zlBwPreludeInflight.set(preludeUrl, p);
 return p;
};
export const zlBwPreludeText = (preludeUrl: string): string | null => {
 const hit = zlBwPreludeCache.get(preludeUrl);
 if (hit !== undefined) return hit;
 const t = zlSyncBlobText(preludeUrl);
 if (t !== null && t.indexOf("__zlPreludeInit") >= 0) {
  zlBwPreludeStore(preludeUrl, t);
  return t;
 }
 
 void zlBwPreludeWarm(preludeUrl);
 return null;
};

export const zlBwPreludeClearForTests = (): void => {
 zlBwPreludeCache.clear();
 zlBwPreludeInflight.clear();
 zlNatFetch = null;
};


export const zlBlobWrapInlineSource = (kind: "classic" | "module", preludeText: string, text: string): string =>
 kind === "module"
  ? preludeText + "\n" + text + "\n;try{URL.revokeObjectURL(self.location.href)}catch{}"
  : preludeText + "\n" + text;

const zlVbaseOf = (w: Record<string, unknown>, pageUrl: string): string => {
 const vo = w.__zlVO;
 const vp = (w.__ZL as { vpath?: unknown } | undefined)?.vpath;
 return typeof vo === "string" && vo && typeof vp === "string" && vp[0] === "/" ? vo + vp : pageUrl;
};

export const zlWrapWorkerUrl = (
 w: Record<string, unknown>,
 site: string,
 pageUrl: string,
 u: string,
 o?: { type?: string },
): string | null => {
 if (typeof u !== "string" || !u.startsWith("blob:")) return null;
 if (!site) return null;
 
 const ctl = swc();
 if (!ctl || typeof ctl.scriptURL !== "string") return null;
 let origin = "";
 try {
  origin = new URL(ctl.scriptURL).origin;
 } catch {
  return null;
 }
 const base = zlVbaseOf(w, pageUrl);
 if (!base) return null;
 const text = zlSyncBlobText(u);
 if (text === null) return null;
 const kind = o && o.type === "module" ? "module" : "classic";
 const preludeUrl = zlBwUrl(origin, site, base);
 let preludeText = zlBwPreludeText(preludeUrl);
 if (preludeText === null && base !== pageUrl) {
  
  preludeText = zlBwPreludeText(zlBwUrl(origin, site, pageUrl));
 }
 const src = preludeText !== null
  ? zlBlobWrapInlineSource(kind, preludeText, text)
  : zlBlobWrapSource(kind, preludeUrl, text);
 try {
  const U = (globalThis as unknown as { URL?: { createObjectURL?: unknown } }).URL;
  const B = (globalThis as unknown as { Blob?: new (p: unknown[], o2?: { type: string }) => unknown }).Blob;
  if (!U || typeof U.createObjectURL !== "function" || !B) return null;
  return U.createObjectURL(new B([src], { type: "text/javascript" }));
 } catch {
  return null;
 }
};

export function applyRelay(w: Record<string, unknown>, site: string, pageUrl: string): void {

try {
 if (!zlNatFetch) {
  const wf = (w as { fetch?: unknown }).fetch;
  if (typeof wf === "function") {
   zlNatFetch = wf.bind(w) as (u: string, i?: unknown) => Promise<{ ok: boolean; text(): Promise<string> }>;
  }
 }
} catch { /* best effort: the warm falls back to globalThis.fetch */ }

try {
 const ctl0 = swc();
 const b0 = zlVbaseOf(w, pageUrl);
 if (ctl0 && typeof ctl0.scriptURL === "string" && b0) {
  void zlBwPreludeWarm(zlBwUrl(new URL(ctl0.scriptURL).origin, site, b0));
 }
} catch { /* best effort: the first wrap re-kicks the warm */ }

/* ---- worker WebSocket relay + serviceWorker shim ------------------- */


const relay = (e: MessageEvent) => {
 const d = e.data as { zl?: string; msg?: unknown };
 if (d && (d.zl === "ws" || d.zl === "mint")) {
    const ctl = swc();
 if (ctl) ctl.postMessage(d.msg, e.ports as unknown as MessagePort[]);
 else {
 
 const p = e.ports[0];
 if (p) {
 
 if (d.zl === "mint") p.postMessage({ ok: false, error: "no controller" });
 else p.postMessage({ ev: "error", code: 1006, clean: false });
 p.close();
 }
 }
 }
};

const windowRelay = (e: MessageEvent) => {
 if (e.origin !== location.origin || (e.source as unknown) !== w) return;
 relay(e);
};
addEventListener("message", windowRelay);


{
 
 type SWArg = string | { name?: string; type?: string; credentials?: string };
 
 const swBlobWrapCache = new Map<string, string>();
 const OSW = w.SharedWorker as (new (u: string, o?: SWArg) => SharedWorker) | undefined;
 if (OSW) {
 const SWC: new (u: string, o?: SWArg) => SharedWorker = OSW;
 class ZlSharedWorker extends SWC {
  constructor(u: string, o?: SWArg) {
   
   const mode = typeof o === "object" && o ? o.type ?? "classic" : "classic";
   const credentials = typeof o === "object" && o ? o.credentials ?? "same-origin" : "same-origin";
   const suffix = "\u0000zl:" + site + ":" + mode + ":" + credentials;
   const scoped: SWArg =
    typeof o === "string"
     ? o + suffix
     : { ...(o ?? {}), name: ((o && o.name) || "") + suffix };
   const skey = u + "\u0000" + site + "\u0000" + mode;
   let wrapped = swBlobWrapCache.get(skey) ?? null;
   if (!wrapped) {
    wrapped = zlWrapWorkerUrl(w, site, pageUrl, u, typeof o === "object" && o ? o : undefined);
    if (wrapped) swBlobWrapCache.set(skey, wrapped);
   }
   super(wrapped ?? u, scoped);
   this.port.addEventListener("message", relay);
   tapChannel(this.port);
  }
 }
 try {
 w.SharedWorker = ZlSharedWorker;
 } catch { /* read-only: shared workers stay unrelayed */ }
 }
}


{
 const OW = w.Worker as (new (u: string, o?: WorkerOptions) => Worker) | undefined;
 if (OW) {
 const WC: new (u: string, o?: WorkerOptions) => Worker = OW;
 class ZlWorker extends WC {
  constructor(u: string, o?: WorkerOptions) {
   const wrapped = zlWrapWorkerUrl(w, site, pageUrl, u, o);
   super(wrapped ?? u, o);
   this.addEventListener("message", relay);
   tapChannel(this);
   
   if (wrapped && (!o || o.type !== "module")) {
    try {
     URL.revokeObjectURL(wrapped);
    } catch { /* best effort */ }
   }
  }
 }
 try {
 w.Worker = ZlWorker;
 } catch { /* read-only: dedicated workers stay unrelayed */ }
 }
}



{
 const NS = (navigator as { serviceWorker?: unknown }).serviceWorker;
 if (NS && site) {
  const LS = w.localStorage as unknown as Storage;
  const K = "swreg";
  
  
  const swEngOrigin = (() => {
    try {
      return new NativeURL(pageUrl).origin;
    } catch {
      return "";
    }
  })();
  const swQuery = (message: unknown, timeout: number): Promise<{ ok?: boolean; error?: string } | null> =>
    new Promise((res) => {
      controlQuery(message, res, timeout);
    });
  swShimApply(
    NS as object,
    { get: () => LS.getItem(K), set: (v: string) => LS.setItem(K, v), clear: () => LS.removeItem(K) },
    () => {
      const vo = w.__zlVO;
      const vp = (w.__ZL as { vpath?: unknown } | undefined)?.vpath;
      return typeof vo === "string" && vo && typeof vp === "string" && vp[0] === "/" ? vo + vp : pageUrl;
    },
    {
      engineOrigin: swEngOrigin,
      baseWaitMs: 2000,
      decodeRoutes: (routes) =>
        swQuery({ type: "zl:decodeRoutes", routes }, 5000).then((r) => {
          const d = (r as { dests?: unknown } | null)?.dests;
          return Array.isArray(d) ? (d as (string | null)[]) : null;
        }),
      forwardRegister: (payload) => swQuery(payload, 30000),
      forwardUnregister: (payload) => swQuery(payload, 5000),
    },
  );
 }
}


}
