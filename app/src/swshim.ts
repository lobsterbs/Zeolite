/* navigator.serviceWorker shim (Phase 6, 1.6 Hydride).

 A browser allows exactly one real service worker registration per
 scope, and the engine owns this scope. A proxied page's
 navigator.serviceWorker API is therefore virtualized: registrations
 are per-origin records kept in the site-scoped storage the bootstrap
 installs, and the state machine advances on microtasks so
 shape-matching libraries keep working.

 #576: the shim is truthful end to end. The JS-literal rewriter mints
 the page's URL literals into engine token routes, so register() can
 arrive with an opaque engine URL as its script or scope argument;
 engine-origin arguments are decoded back to the virtual destination
 over zl:decodeRoutes (page-admitted, bounded worker-side) before
 validation. A registration that runs before the virtual-origin
 marker lands is queued behind a bounded wait for the virtual base,
 then recovers the base from the kernel's decode of the client's
 own route (#738), and fails closed with a native-style TypeError
 only when neither lands: it is never resolved against the raw
 engine route. The
 register forward rides a reply port, and the promise settles only
 when the kernel confirms the guest realm is running (or rejects
 with the kernel's stable failure reason), so a successful
 registration always means an executable guest worker exists.

 Honest limits, by design: the fake states skip the real waiting
 periods. #708: controller is virtualized too - once the page's
 virtual base resolves off the engine origin the container's
 controller reads null, exactly like a direct load of a site with
 no active worker; the engine's own seams keep the captured worker
 via the __zlSwCtl handle (siteid.swc). */
import { NativeURL } from "./bootstrap/anchorshim";

export interface VirtualWorker extends EventTarget {
  scriptURL: string;
  state: string;
}

export interface VirtualRegistration extends EventTarget {
  scope: string;
  waiting: VirtualWorker | null;
  installing: VirtualWorker | null;
  active: VirtualWorker | null;
  unregister(): Promise<boolean>;
}

/* #477 wave 3: the virtual registration is now also forwarded, best
   effort, to the engine's real controller, which spawns the page's
   guest realm on the guest-host page. The forward never changes the
   virtual promise shape, and a missing or silent controller leaves
   the virtual semantics unchanged. The worker re-derives the page
   origin from the sender route, so the payload grants the page no
   power beyond its own registration. */
let guestCtl: { postMessage(m: unknown): void } | null = null;

function guestForward(m: Record<string, unknown>): void {
  try {
    if (guestCtl) guestCtl.postMessage(m);
  } catch {
    /* best-effort: the virtual registration stands either way */
  }
}

export interface SwShimStore {
  get(): string | null;
  set(v: string): void;
  clear(): void;
}

/* #576: page-realm dependencies the relay wires in: the engine
   origin (to recognize rewriter-minted token arguments), the bounded
   zl:decodeRoutes oracle, and the reply-port register forward. All
   optional: without them the shim keeps the wave-3 sync contract. */
export interface SwShimDeps {
  engineOrigin?: string;
  baseWaitMs?: number;
  decodeRoutes?: (routes: string[]) => Promise<(string | null)[] | null>;
  forwardRegister?: (payload: Record<string, unknown>) => Promise<{ ok?: boolean; error?: string } | null>;
  forwardUnregister?: (payload: Record<string, unknown>) => Promise<{ ok?: boolean; error?: string } | null>;
}

/* #474: exact-origin compare - the old startsWith(origin) prefix test
   admitted lookalike hosts. #473: the DEFAULT scope is the script
   directory, like the native container; an explicit scope resolves
   against the page. Cross-origin or malformed inputs throw TypeError
   like the native register. */
function scopeFor(pageUrl: string, scope: string | undefined, scriptHref: string): string {
  const pageOrigin = new NativeURL(pageUrl).origin;
  if (scope === undefined) {
    const s = new NativeURL("./", scriptHref);
    if (s.origin !== pageOrigin) {
      throw new TypeError("Origin");
    }
    return s.href;
  }
  let s: URL | null = null;
  try {
    s = new NativeURL(scope, pageUrl);
  } catch {
    /* malformed below */
  }
  if (!s || s.origin !== pageOrigin) {
    throw new TypeError("Origin");
  }
  return s.href;
}

type StoredRegistration = { scriptURL: string; scope: string };

function storedRecords(store: SwShimStore): StoredRegistration[] {
  const raw = store.get();
  if (raw === null) return [];
  try {
    const parsed = JSON.parse(raw);
    const entries = Array.isArray(parsed) ? parsed : [parsed];
    return entries.filter((r): r is StoredRegistration =>
      !!r && typeof r === "object" &&
      typeof r.scriptURL === "string" && typeof r.scope === "string"
    );
  } catch {
    return [];
  }
}

function writeStoredRecords(store: SwShimStore, records: StoredRegistration[]): void {
  if (records.length) store.set(JSON.stringify(records));
  else store.clear();
}

/* #738: native ready never resolves until a registration with an
   active worker exists; the old shape resolved undefined and site
   code read .active off nothing (the tiktok webapp chunk
   pageerror). A waiter settles when a record is stored in this
   realm, bounded by the realm lifetime exactly like the native
   attribute. */
const readyWaiters = new Set<{
  store: SwShimStore;
  pageUrl: SwShimPageBase;
  deps?: SwShimDeps;
  resolve: (reg: VirtualRegistration) => void;
}>();

function settleReadyWaiters(): void {
  for (const w of Array.from(readyWaiters)) {
    void readyVirtualBase(w.pageUrl, w.deps).then((b) => {
      const reg = b ? swShimGet(w.store, b) : undefined;
      if (reg) {
        readyWaiters.delete(w);
        w.resolve(reg);
      }
    });
  }
}

function putStoredRecord(store: SwShimStore, record: StoredRegistration): void {
  const records = storedRecords(store).filter((r) => r.scope !== record.scope);
  records.push(record);
  writeStoredRecords(store, records);
  settleReadyWaiters();
}

function removeStoredRecord(store: SwShimStore, scope: string, scriptURL: string): void {
  const records = storedRecords(store).filter((r) => r.scope !== scope || r.scriptURL !== scriptURL);
  writeStoredRecords(store, records);
}

function recordsForOrigin(store: SwShimStore, pageUrl: string): StoredRegistration[] {
  const origin = new NativeURL(pageUrl).origin;
  return storedRecords(store).filter((record) => {
    try {
      const script = new NativeURL(record.scriptURL);
      const scope = new NativeURL(record.scope);
      const badPath = /%(?:2f|5c)/i;
      return script.origin === origin && scope.origin === origin &&
        /^https?:$/.test(script.protocol) && /^https?:$/.test(scope.protocol) &&
        script.href === record.scriptURL && scope.href === record.scope &&
        !badPath.test(script.pathname) && !badPath.test(scope.pathname) &&
        !script.hash && !scope.hash && !scope.search &&
        !script.username && !script.password;
    } catch {
      return false;
    }
  });
}

function registration(
  scriptURL: string,
  scope: string,
  store: SwShimStore,
  settled: boolean,
  deps?: SwShimDeps,
): VirtualRegistration {
  /* #745: a real ServiceWorkerRegistration and ServiceWorker are
     EventTargets; x.com's boot calls removeEventListener on the
     registration and the plain object threw, sinking the boot after a
     successful register(). Both are built on real EventTargets now;
     statechange is the only event fired, and the honest limits above
     (fake states, no waiting periods) are unchanged. */
  const worker = Object.assign(new EventTarget(), {
    scriptURL,
    state: settled ? "activated" : "installing",
  }) as VirtualWorker;
  const reg = Object.assign(new EventTarget(), {
    scope,
    waiting: null,
    installing: settled ? null : worker,
    active: settled ? worker : null,
    unregister: async () => {
      if (deps?.forwardUnregister) {
        const result = await deps.forwardUnregister({
          type: "zl:guestUnregister",
          scriptURL,
          scope,
        }).catch(() => null);
        if (!result || result.ok !== true) return false;
      } else {
        guestForward({ type: "zl:guestUnregister", scriptURL, scope });
      }
      removeStoredRecord(store, scope, scriptURL);
      return true;
    },
  });
  if (!settled) {
    void Promise.resolve()
      .then(() => Promise.resolve())
      .then(() => {
        worker.state = "activated";
        reg.installing = null;
        reg.active = worker;
        worker.dispatchEvent(new Event("statechange"));
      });
  }
  return reg;
}

/** Validate and canonicalize a registration WITHOUT storing it.
    #576: the store is written only after the kernel confirms the
    guest realm, so a rejected registration leaves prior records
    intact. */
export function swShimRecord(
  pageUrl: string,
  scriptURL: string | URL,
  options?: { scope?: string },
): { scriptURL: string; scope: string } {
  /* #474: a cross-origin or malformed script URL is a native-style
     TypeError, never a foreign registration. */
  let script: URL | null = null;
  try {
    script = new NativeURL(scriptURL + "", pageUrl);
  } catch {
    /* malformed below */
  }
  if (!script || script.origin !== new NativeURL(pageUrl).origin) {
    throw new TypeError("Origin");
  }
  return { scriptURL: script.href, scope: scopeFor(pageUrl, options?.scope, script.href) };
}

/** register(): record the (per-origin) registration and return a live
    one whose worker settles installing -> activated. */
export function swShimRegister(
  store: SwShimStore,
  pageUrl: string,
  scriptURL: string | URL,
  options?: { scope?: string },
): VirtualRegistration {
  const rec = swShimRecord(pageUrl, scriptURL, options);
  putStoredRecord(store, rec);
  return registration(rec.scriptURL, rec.scope, store, false);
}

/** Native getRegistration takes a client URL, not a scope URL. The
    longest same-origin scope containing that client wins. */
export function swShimGet(
  store: SwShimStore,
  pageUrl: string,
  clientUrl?: string,
  deps?: SwShimDeps,
): VirtualRegistration | undefined {
  let target: URL;
  try {
    target = new NativeURL(clientUrl ?? pageUrl, pageUrl);
  } catch {
    return undefined;
  }
  const origin = new NativeURL(pageUrl).origin;
  if (target.origin !== origin) return undefined;
  const rec = recordsForOrigin(store, pageUrl)
    .filter((candidate) => {
      try {
        const scope = new NativeURL(candidate.scope);
        return scope.origin === origin && target.pathname.startsWith(scope.pathname);
      } catch {
        return false;
      }
    })
    .sort((a, b) => b.scope.length - a.scope.length)[0];
  return rec ? registration(rec.scriptURL, rec.scope, store, true, deps) : undefined;
}

function swShimGetAll(
  store: SwShimStore,
  pageUrl: string,
  deps?: SwShimDeps,
): VirtualRegistration[] {
  return recordsForOrigin(store, pageUrl)
    .sort((a, b) => a.scope.localeCompare(b.scope))
    .map((r) => registration(r.scriptURL, r.scope, store, true, deps));
}

/** #538: the page-URL basis for the shim. Wave 3 captured the raw
    engine route at bootstrap, so a page's register("sw.js") resolved
    against the opaque route base and the kernel could never
    canonicalize the result - the guest never spawned. The basis is
    now supplied lazily: relay.ts resolves the page's virtual origin
    (__zlVO, installed by the virtual-origin marker) plus the injected
    vpath at call time and falls back to the captured raw URL while
    either is still unknown. An empty resolution fails closed: register
    rejects with a native-style TypeError and the getters resolve
    undefined instead of trusting a foreign record. */
export type SwShimPageBase = string | (() => string);

function shimPageBase(pageUrl: SwShimPageBase): string {
  let v = "";
  try {
    v = typeof pageUrl === "function" ? pageUrl() : pageUrl;
  } catch {
    v = "";
  }
  return typeof v === "string" && v ? v : "";
}

function originOf(u: string): string | null {
  try {
    return new NativeURL(u).origin;
  } catch {
    return null;
  }
}

/* #576: engine-origin arguments are rewriter-minted token routes:
   ask the worker to decode them back to the virtual destination.
   Anything else passes through untouched; a token that fails to
   decode fails closed with a native-style TypeError. */
async function decodeEngineArg(deps: SwShimDeps | undefined, value: string): Promise<string> {
  if (!deps || !deps.engineOrigin || !deps.decodeRoutes) return value;
  if (originOf(value) !== deps.engineOrigin) return value;
  const dests = await deps.decodeRoutes([value]).catch(() => null);
  const d = dests && dests[0];
  if (typeof d !== "string" || !d) throw new TypeError("Origin");
  return d;
}

/* #576: the virtual base may not be ready at the earliest moment
   page JavaScript can run (the marker lands asynchronously). Wait a
   bounded time for it; the raw engine route is never handed back for
   a registration, and a base that never lands fails closed as empty
   (which swShimRecord rejects).
   #738: a heavy first load can keep the SW event loop busy past the
   bound, and a site registers exactly once, so a marker that lands
   late turned into a permanent TypeError. The client's own engine
   route is decodable truth: the wait asks the kernel's bounded
   decodeRoutes oracle (the same decode zl:getVirtualOrigin performs
   worker-side) to turn it back into the virtual page URL before
   failing closed. Garbage and foreign routes decode to null and the
   empty fail-closed contract is unchanged. */
async function readyVirtualBase(pageUrl: SwShimPageBase, deps: SwShimDeps | undefined): Promise<string> {
  let b = shimPageBase(pageUrl);
  if (!deps || !deps.engineOrigin || originOf(b) !== deps.engineOrigin) return b;
  const deadline = Date.now() + (deps.baseWaitMs ?? 2000);
  while (originOf(b) === deps.engineOrigin) {
    if (Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, 25));
    b = shimPageBase(pageUrl);
  }
  if (originOf(b) !== deps.engineOrigin) return b;
  if (deps.decodeRoutes) {
    const dests = await deps.decodeRoutes([b]).catch(() => null);
    const d = dests && dests[0];
    if (typeof d === "string" && d && originOf(d) !== deps.engineOrigin) return d;
    /* The oracle round-trip bought the marker time to land. */
    b = shimPageBase(pageUrl);
    if (originOf(b) !== deps.engineOrigin) return b;
  }
  return "";
}

export function swShimApply(
  container: object,
  store: SwShimStore,
  pageUrl: SwShimPageBase,
  deps?: SwShimDeps,
): void {
  const c = container as Record<string, unknown>;
  try {
    const ctl = c.controller;
    guestCtl = ctl && typeof (ctl as { postMessage?: unknown }).postMessage === "function"
      ? (ctl as { postMessage(m: unknown): void })
      : null;
  } catch {
    guestCtl = null;
  }
  /* #833: save the native controller reader BEFORE the shadow below
     installs an own getter - after shadowing, c.controller is the
     shim's own getter, so the controllerchange recapture must go
     through the prototype's native descriptor (a real browser keeps
     controller on ServiceWorkerContainer.prototype). The engine
     update poll swaps workers (skipWaiting + clients.claim); on
     controllerchange re-capture so __zlSwCtl and the guest forward
     follow the live worker instead of posting to the dead one. */
  /* a real browser keeps controller on the container prototype, one hop up */
  const pd = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(c) ?? {}, "controller");
  const nativeCtlGet: (() => unknown) | undefined = pd && typeof pd.get === "function" ? () => pd.get!.call(c) : undefined;
  const recapture = (): void => {
    try {
      const live = nativeCtlGet ? nativeCtlGet() : c.controller;
      guestCtl = live && typeof (live as { postMessage?: unknown }).postMessage === "function"
        ? (live as { postMessage(m: unknown): void })
        : null;
      if (guestCtl) {
        try {
          Object.defineProperty(globalThis, "__zlSwCtl", {
            configurable: true,
            writable: true,
            enumerable: false,
            value: guestCtl,
          });
        } catch {
          /* keep the old handle */
        }
      }
    } catch {
      /* container unreadable: keep the old handle */
    }
  };
  try {
    (c as { addEventListener?: (t: string, l: () => void) => void }).addEventListener?.("controllerchange", recapture);
  } catch {
    /* no event target: the one-shot capture stands */
  }
  /* #708: controller was the last native engine-origin leak on this
     container: a virtualized page reading
     navigator.serviceWorker.controller got the engine worker (scriptURL
     https://<engine-host>/zlsw/sw.js) while a direct load of the same
     site shows null. Publish the captured worker for the engine's own
     seams and shadow the instance property: page code sees null once
     the virtual base resolves off the engine origin. While the marker
     has not landed the base is the raw engine URL, so the getter
     returns the real worker (fail-open to native, the same lazy-base
     contract as register/getRegistration below). */
  /* Only virtualize when a real engine worker was captured: a real
     ServiceWorker always has postMessage, so a container whose
     controller does gets the shadow; anything else keeps the
     native property untouched. */
  if (guestCtl) {
    try {
      Object.defineProperty(globalThis, "__zlSwCtl", {
        configurable: true,
        writable: true,
        enumerable: false,
        value: guestCtl,
      });
    } catch {
      /* the held handle stays module-local */
    }
    try {
      Object.defineProperty(c, "controller", {
        configurable: true,
        get: () => {
          const eo = deps && deps.engineOrigin;
          /* #833: read the live native worker, not the stale capture */
          const live = nativeCtlGet ? nativeCtlGet() : guestCtl;
          if (!eo) return live;
          const b = shimPageBase(pageUrl);
          const o = originOf(b);
          if (o && o !== eo) return null;
          return live;
        },
      });
    } catch {
      /* controller stays native */
    }
  }
  c.register = ((u: string | URL, o?: { scope?: string }) => {
    /* #474: a native-style rejected promise, not a sync throw. */
    return (async () => {
      const script = await decodeEngineArg(deps, u + "");
      const scope = o && o.scope != null ? await decodeEngineArg(deps, o.scope + "") : undefined;
      const base = await readyVirtualBase(pageUrl, deps);
      const rec = swShimRecord(base, script, scope === undefined ? undefined : { scope });
      if (deps?.forwardRegister) {
        /* #576: settle from the kernel reply only: ok means the guest
           realm is running; a rejection carries the stable failure
           reason and stores nothing. */
        const fwd = await deps.forwardRegister({
          type: "zl:guestRegister",
          scriptURL: rec.scriptURL,
          scope: rec.scope,
        }).catch(() => null);
        if (!fwd || fwd.ok !== true) {
          const reason = fwd && typeof fwd.error === "string" && fwd.error
            ? fwd.error
            : "service worker registration failed";
          throw new TypeError(reason);
        }
        putStoredRecord(store, rec);
      } else {
        /* Wave-3 best-effort forward for callers without deps. */
        putStoredRecord(store, rec);
        guestForward({ type: "zl:guestRegister", scriptURL: rec.scriptURL, scope: rec.scope });
      }
      return registration(rec.scriptURL, rec.scope, store, false, deps);
    })();
  }) as unknown;
  c.getRegistration = ((s?: string) => {
    return (async () => {
      const scope = s != null ? await decodeEngineArg(deps, s) : undefined;
      const b = await readyVirtualBase(pageUrl, deps);
      return b ? swShimGet(store, b, scope, deps) : undefined;
    })();
  }) as unknown;
  c.getRegistrations = (() => {
    return (async () => {
      const b = await readyVirtualBase(pageUrl, deps);
      return b ? swShimGetAll(store, b, deps) : [];
    })();
  }) as unknown;
  try {
    Object.defineProperty(c, "ready", {
      configurable: true,
      /* #738: native shape - pending until an active registration
         exists, never a resolved undefined. */
      get: () =>
        readyVirtualBase(pageUrl, deps).then((b) => {
          const reg = b ? swShimGet(store, b) : undefined;
          if (reg) return Promise.resolve(reg);
          return new Promise<VirtualRegistration>((resolve) => {
            readyWaiters.add({ store, pageUrl, deps, resolve });
          });
        }),
    });
  } catch {
    /* ready stays native: some engines make it read-only */
  }
}
