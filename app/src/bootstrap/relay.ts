/* Worker WebSocket relay, Worker/SharedWorker channel hooks and the
   navigator.serviceWorker shim. Split out of the bootstrap entry.
   Issue #32: the entry passes an opaque site token (the virtualization
   gate) and the page's own engine URL (the shim's base), never the
   real destination. */

import { swShimApply } from "../swshim";
import { NativeURL } from "./anchorshim";
import { controlQuery } from "./controlquery";
import { swc } from "./siteid";

/* The wrapper shapes the prelude posts (zl:"ws" / zl:"mint") must
   never reach app handlers on a tapped channel. */
const isWrapper = (d: unknown): boolean =>
 !!d &&
 typeof d === "object" &&
 ((d as { zl?: unknown }).zl === "ws" || (d as { zl?: unknown }).zl === "mint");

/* Tap a worker channel (a dedicated Worker object, a SharedWorker
   port) so app-registered message handlers skip wrapper shapes while
   the relay listener - registered before the tap - still sees them.
   onmessage becomes an own property shadowing the native accessor;
   a lazily-registered internal listener delivers non-wrapper
   messages, matching native order (the handler fires relative to
   listeners by assignment time, and setting onmessage starts a
   MessagePort, which addEventListener never does).
   addEventListener("message") callbacks are wrapped through a
   WeakMap so removeEventListener maps back. */
export const tapChannel = (t: Worker | MessagePort): void => {
 const nativeAdd = t.addEventListener.bind(t) as (...a: unknown[]) => void;
 const nativeRemove = t.removeEventListener.bind(t) as (...a: unknown[]) => void;
 /* #472: key by (callback, capture) and reuse the wrapper - the old
    raw-callback key double-delivered on repeated adds and broke
    removal identity. */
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
 /* #284: filter both listener shapes - an object listener must not see
    wrapper envelopes any more than a function one does. */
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

/* #537: page-created blob workers never surface as script requests -
   Chromium serves blob: worker scripts from the blob store without a
   fetch event, so the SW-side prelude injection cannot reach them.
   The page bootstrap wraps them instead: the original blob source is
   read synchronously (a sync XHR completes before app code can revoke
   the URL), inlined behind an importScripts()/import() of the
   engine's /zl-bw/ prelude route, and the real constructor receives
   a fresh wrapper blob URL. The route token carries page-known data
   only (the opaque site token and the page's own virtual URL), never
   an engine secret. Any failure falls back to the native constructor.
   Both helpers are exported for the regression tests. */
export const zlBwUrl = (origin: string, site: string, base: string): string =>
 origin + "/zl-bw/?c=" + encodeURIComponent(JSON.stringify({ s: site, b: base }));

export const zlBlobWrapSource = (kind: "classic" | "module", preludeUrl: string, text: string): string =>
 kind === "module"
  /* #537: a module wrapper rides a STATIC import declaration, not a
     dynamic import() call: the declaration text must not carry the
     dynamic-import shape (the CI SWIMPORT gate), and a static import
     evaluates the prelude before the module body either way. The
     /zl-bw/ response is a plain script with no exports, a valid ES
     module, and blob-worker fetches reach the SW like any other.
     The module wrapper also revokes its OWN blob URL at the end of
     the module body: Chromium 131 resolves a module worker's blob
     script asynchronously, after the constructor returns, so the
     page-side immediate revoke that is safe for the synchronous
     classic load would kill the module load instead (an empty
     worker error event; the prelude import never reaches the SW).
     The module body only runs once the load succeeded, so the
     self-revoke is both late enough and bounded. */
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

/* #745 pin 289/290: live probes on the deployed engine showed a
   pane-created blob worker is NOT service-worker controlled in
   Chromium: inside it navigator.serviceWorker.controller is null and
   its importScripts() of the engine-origin /zl-bw/ URL never reaches
   the SW (no netlog row) - the request goes straight to the origin
   server, which has no /zl-bw/ route, so importScripts throws
   NetworkError and the whole worker realm dies (on x.com the WebGL
   fingerprint and anti-debug workers took the login card down with
   them). The creating PAGE is controlled, so the page fetches the
   prelude text itself and the wrapper inlines it: the worker realm
   boots its prelude with no network dependency. Pin 290 (probe 66)
   showed the pane's SYNCHRONOUS XHR of the /zl-bw/ route also
   bypasses the SW (sync XHR 404 from the origin server while an
   async fetch of the same URL returns the 200 prelude through the
   SW), so the prelude is fetched with an async fetch(): warmed
   eagerly at applyRelay time and re-kicked on every cache miss,
   while the sync XHR stays as a same-tick fast path where the SW
   does intercept it. If neither lands before the first wrap, that
   wrap falls back to the importScripts()/import() URL wrapper below,
   which still works for SW-controlled workers. */
/* pin 291: the prelude warm must ride the NATIVE fetch, captured at
   applyRelay time (the bootstrap entry calls applyRelay before
   applyReemit replaces window.fetch). In a virtualized pane the
   page location origin is the VIRTUAL origin, so the re-emit shim
   reads the engine-origin /zl-bw/ URL as a cross-origin destination
   and mints a route for it; the request then never reaches the SW
   /zl-bw/ branch as a plain non-foreign GET and the warm silently
   fails (probe 68: no /zl-bw/ netlog row, wrappers stayed
   importScripts-shaped, the login card still vanished). Null until
   applyRelay runs; tests inject through zlBwSetFetchForTests. */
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
 /* pin 290: sync XHR bypassed the SW in the pane; fill via async fetch */
 void zlBwPreludeWarm(preludeUrl);
 return null;
};
/* test-only: the cache is module-global, suites reset between cases */
export const zlBwPreludeClearForTests = (): void => {
 zlBwPreludeCache.clear();
 zlBwPreludeInflight.clear();
 zlNatFetch = null;
};

/* #745 pin 289: the inline wrapper - prelude text first, worker body
   after it, no network call at all. The module shape keeps the
   self-revoke suffix (Chromium 131 loads a module blob asynchronously,
   past the constructor). */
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
 /* The page's location is virtualized (vorigin), so pageUrl's origin
  is the VIRTUAL origin: the prelude URL must be same-origin with the
  engine or the SW cannot serve it (a cross-origin module import
  would CORS-fail, a classic importScripts would be foreign-routed).
  The controller's scriptURL carries the real engine origin; no
  controller means no engine context at all, so the wrap fails closed
  to the native constructor. */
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
  /* pin 291 cache-key drift: the apply-time warm keyed the prelude
     under the page URL because the virtual-origin marker had not
     landed yet; the SW decodes an engine-route base to the same
     virtual URL, so that stored text IS this prelude. Check the
     page-URL key before falling back to the importScripts wrapper. */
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
/* pin 291: capture the native fetch FIRST - the entry calls
   applyReemit (which replaces window.fetch with the re-emit shim)
   only after applyRelay returns. */
try {
 if (!zlNatFetch) {
  const wf = (w as { fetch?: unknown }).fetch;
  if (typeof wf === "function") {
   zlNatFetch = wf.bind(w) as (u: string, i?: unknown) => Promise<{ ok: boolean; text(): Promise<string> }>;
  }
 }
} catch { /* best effort: the warm falls back to globalThis.fetch */ }
/* #745 pin 290: warm the blob-worker prelude cache at relay-apply
   time. Page code constructs workers seconds after bootstrap, so the
   async fetch kicked off here has landed by the first wrap and the
   inline prelude needs no network call inside the worker realm. */
try {
 const ctl0 = swc();
 const b0 = zlVbaseOf(w, pageUrl);
 if (ctl0 && typeof ctl0.scriptURL === "string" && b0) {
  void zlBwPreludeWarm(zlBwUrl(new URL(ctl0.scriptURL).origin, site, b0));
 }
} catch { /* best effort: the first wrap re-kicks the warm */ }

/* ---- worker WebSocket relay + serviceWorker shim ------------------- */
/* 1.6 Hydride: workers have no direct channel to the service worker.
 The worker prelude posts its zl:wsOpen to the parent page; this relay
 forwards it (with the transferred port) to the engine controller.
 2.3 Selenide: shared workers have no parent-page postMessage, so
 their prelude posts the same message on its newest connect port - the
 SharedWorker wrapper below hooks that port into this same relay.
 #54 residual 2: the prelude also mints through this relay (a
 zl:"mint" wrapper carries a zl:mint control message the same way),
 so worker fetch inputs ride keyed routes like the page's own
 seams. The wrappers ride the app's own channels (a dedicated
 Worker's object, a SharedWorker's port), so each hook below
 taps its channel after the relay listener: app handlers never
 see a wrapper shape. */

const relay = (e: MessageEvent) => {
 const d = e.data as { zl?: string; msg?: unknown };
 if (d && (d.zl === "ws" || d.zl === "mint")) {
    const ctl = swc();
 if (ctl) ctl.postMessage(d.msg, e.ports as unknown as MessagePort[]);
 else {
 /* No controller: the page shim fails closed; the relay must too, or
 a worker-relayed socket hangs CONNECTING forever. The terminal error
 carries the close code (the worker prelude closes on it). */
 const p = e.ports[0];
 if (p) {
 /* #54: a mint port is refused (ok:false), not sent a socket
 error - the caller resolves null immediately instead of
 waiting out its mint timeout. */
 if (d.zl === "mint") p.postMessage({ ok: false, error: "no controller" });
 else p.postMessage({ ev: "error", code: 1006, clean: false });
 p.close();
 }
 }
 }
};
/* #169: the window-level arm fails closed: a message is only relayed
 as the page when it is same-origin and self-posted (e.source is this
 window); a cross-origin or child-frame sender can no longer pose as
 the page toward the engine's seams. The Worker-object and
 SharedWorker-port taps below keep the plain relay: those channels
 are page-owned hardware, not arbitrary senders. */
const windowRelay = (e: MessageEvent) => {
 if (e.origin !== location.origin || (e.source as unknown) !== w) return;
 relay(e);
};
addEventListener("message", windowRelay);

/* SharedWorker ctor wrapper (2.3 Selenide): the wrapper does not touch
 the script URL (same routing story as dedicated workers: relative
 URLs resolve engine-local, the SW recovers the destination) - it
 only bridges the worker's WebSocket control messages, which arrive
 on the SharedWorker's port instead of a page message event. Page
 code never sees the traffic; a read-only SharedWorker property
 keeps the native ctor (no relay, documented limit). */
{
 /* #275: subclass the real ctors so instances keep instanceof and
    new-only construction semantics while the relay hooks run.
    ponytail: inline SharedWorker arg union - this lib set lacks
    SharedWorkerOptions (name/type/credentials members only). */
 type SWArg = string | { name?: string; type?: string; credentials?: string };
 /* #537: wrapper blob URLs for blob SharedWorkers are cached per
  (script URL, site, mode): the browser keys shared-worker identity
  by resolved script URL, so two tabs of the same virtual site must
  get the SAME wrapper URL to keep sharing one context. Cached
  wrappers are never revoked: a later tab must still be able to load
  the same URL. */
 const swBlobWrapCache = new Map<string, string>();
 const OSW = w.SharedWorker as (new (u: string, o?: SWArg) => SharedWorker) | undefined;
 if (OSW) {
 const SWC: new (u: string, o?: SWArg) => SharedWorker = OSW;
 class ZlSharedWorker extends SWC {
  constructor(u: string, o?: SWArg) {
   /* #260: the browser keys SharedWorker identity by resolved script
      URL + name, so two virtual sites on the one engine origin that
      ask for the same URL and name would share a single worker
      context (state bleed across sites). The name is never readable
      from JS (a SharedWorker exposes only .port), so folding the
      opaque site token into it gives each virtual site its own
      worker instances while same-site tabs still share theirs. The
      script URL stays untouched, so loading and routing keep the
      correct virtual context. Residual: a hostile same-engine page
      that knows another site's token could still compute the scoped
      name and force sharing - all virtual sites are same-origin to
      the browser by design; the token is the practical boundary. */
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

/* Dedicated Worker hook: a dedicated worker's postMessage lands on
 the Worker object's own message channel, not the window, so the
 relay listens there too; the tap keeps wrappers out of the app's
 handlers. The script URL stays untouched (same routing story as
 the SharedWorker wrapper: relative URLs resolve engine-local, the
 SW recovers the destination). */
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
   /* #537: the CLASSIC wrapper blob is pinned by the worker's own
      synchronous pending load (the same guarantee native code relies
      on when it revokes a URL right after construction), so the entry
      can go now. A MODULE wrapper must NOT be revoked here: Chromium
      131 resolves the module worker's blob script asynchronously,
      after the constructor returns, so revoking now kills the load
      (an empty worker error event; the prelude import never reaches
      the SW). The module wrapper source self-revokes at the end of
      its body instead (see zlBlobWrapSource). */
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

/* navigator.serviceWorker shim: per-origin virtual registrations in
 the site-scoped localStorage. No script ever runs - the engine owns
 the only real scope (browser security, documented not hacked).
 Issue #32: the shim base is the page's own engine URL, so the stored
 records contain engine-local strings, never the real destination. */

{
 const NS = (navigator as { serviceWorker?: unknown }).serviceWorker;
 if (NS && site) {
  const LS = w.localStorage as unknown as Storage;
  const K = "swreg";
  /* #538: the guest registration basis must be the page's VIRTUAL
     URL - the kernel canonicalizes script and scope against the
     decoded page origin, so the raw engine route can never yield a
     spawnable identity. The virtual-origin marker lands
     asynchronously, after this bootstrap pass, so the shim gets a
     lazy base: the marker plus the injected vpath once both are
     known, else the captured raw URL (the old wave-3 shape, which
     the kernel safely refuses). */
  /* #576: wire the shim dependencies so registration is truthful:
     the engine origin (to recognize rewriter-minted token arguments),
     the bounded zl:decodeRoutes oracle, and a reply-port forward - the
     register() promise settles only on the kernel guest confirmation,
     and a rejection carries the kernel failure reason. */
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
