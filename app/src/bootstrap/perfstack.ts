/* Performance-entry and Error-stack engine-route relabeling (#wave2
   rows 11/12 of the bscframe leak checklist).

   Re-emitted fetch/XHR/beacon entries and navigation entries name
   ENGINE-ORIGIN routes, and Error().stack frames carry engine-route
   script URLs - both hand the engine host to any environment probe.
   This seam relabels them to virtual URLs in the page realm:

   - performance.getEntries / getEntriesByName / getEntriesByType:
     the returned entries are wrapped (Proxy over the native entry,
     native toString) so `name` reads the relabeled URL.
   - PerformanceObserver: the constructor is a Proxy over the native
     one; the callback receives a wrapped entry list whose getEntries()
     yields relabeled entries.
   - Error.prepareStackTrace (V8): CallSites whose getFileName() is an
     engine-route URL are proxied so the frame reports the relabeled
     URL; an untouched stack is formatted by the previous prepareStackTrace
     (or the default V8 format), so a realm where nothing matches keeps
     byte-identical stack strings.

   Relabel rule: a URL under this realm's NATIVE origin (the engine
   host - the committed route's origin) first tries a real decode of
   the route path (legacy keyless tails decode to the true
   destination); otherwise the engine origin is swapped for the
   realm's virtual origin (__zlVO) keeping path/query/fragment. #812:
   an ENGINE-OWNED route that cannot decode page-side (keyed token) is
   dropped from the entry collections instead - an origin-swapped name
   (https://<site>/zl/<opaque>) is an URL the real site never serves, a
   louder tamper signal than a missing entry. Anything
   not under the engine origin passes through untouched. Fail-closed
   everywhere: a sealed performance/Error surface keeps native reads.

   Armed only by the siteconfig perf-stack key (default off), delivered
   as the window.__ZL init mark and installed by the eval shim; the
   mark is non-enumerable like every other shim mark. */

import { decodePath, engineOwnedPath } from "../codec";

type Relabel = (u: string) => string | null;

/** Build the engine-route -> virtual-URL relabel for this realm.
    #812: entry() may return null - an engine-owned route that cannot
    decode page-side (keyed token) has no faithful virtual URL, so the
    ENTRY is dropped from the collection. frame() never nulls: a dropped
    stack frame would change the stack shape, so engine-internal frames
    keep the origin swap. */
function makeRelabel(w: Record<string, unknown>): { entry: Relabel; frame: (u: string) => string } {
  const engineOrigin = (): string => {
    try {
      const lo = w.location as Location | undefined;
      return lo && typeof lo.origin === "string" ? lo.origin : "";
    } catch {
      return "";
    }
  };
  const virtualOrigin = (): string | null => {
    const m = w.__zlVO;
    return typeof m === "string" && m !== "" ? m : null;
  };
  const swap = (rest: string): string => {
    const vo = virtualOrigin();
    return vo !== null ? vo + rest : engineOrigin() + rest;
  };
  const core = (u: string): string | null => {
    if (typeof u !== "string" || u === "") return u;
    const eo = engineOrigin();
    if (eo === "" || !u.startsWith(eo)) return u;
    const rest = u.slice(eo.length);
    if (rest.startsWith("/")) {
      try {
        const decoded = decodePath(rest);
        if (decoded) return decoded;
      } catch {
        /* undecodable (keyed token without the SW-realm key): fall through */
      }
      /* #812: keyed engine-owned routes (/zl/<opaque>, /zlsw/navset,
         /zl-* extensions) cannot decode in the page realm; drop the
         entry rather than mint an impossible same-site URL. */
      if (engineOwnedPath(rest)) return null;
    }
    return swap(rest);
  };
  return {
    entry: core,
    frame: (u: string): string => core(u) ?? swap(u.slice(engineOrigin().length)),
  };
}

/** Proxy a PerformanceEntry so `name` reads the relabeled URL. */
function relabelEntry(e: unknown, relabel: Relabel): unknown {
  if (!e || typeof e !== "object") return e;
  const name = (e as { name?: unknown }).name;
  if (typeof name !== "string") return e;
  const r = relabel(name);
  if (r === null) return null; /* #812: engine-internal entry dropped */
  if (r === name) return e;
  return new Proxy(e as object, {
    get(t, p, rec) {
      if (p === "name") return r;
      const v = Reflect.get(t, p, t);
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });
}

/** Proxy a PerformanceObserverEntryList so getEntries() relabels. */
function relabelList(list: unknown, relabel: Relabel): unknown {
  if (!list || typeof list !== "object") return list;
  const natGet = (list as { getEntries?: unknown }).getEntries;
  if (typeof natGet !== "function") return list;
  return new Proxy(list as object, {
    get(t, p, rec) {
      if (p === "getEntries") {
        return () =>
          (Reflect.apply(natGet as (...a: unknown[]) => unknown, t, []) as unknown[])
            .map((e) => relabelEntry(e, relabel))
            .filter((e) => e !== null);
      }
      const v = Reflect.get(t, p, t);
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });
}

type CallSiteLike = { getFileName(): unknown; toString(): string };

/** Default V8 stack format (used when no prepareStackTrace was set). */
function defaultStack(err: Error, sites: CallSiteLike[]): string {
  const head = err && err.message ? `${err.name}: ${err.message}` : String(err?.name ?? "Error");
  let s = head;
  for (const cs of sites) s += "\n    at " + cs.toString();
  return s;
}

export function applyPerfStackShim(w: Record<string, unknown>): void {
  if (w.__zlPerfStack) return; /* once per realm */
  try {
    Object.defineProperty(w, "__zlPerfStack", { value: true, configurable: true });
  } catch {
    return;
  }
  const { entry: relabel, frame } = makeRelabel(w);

  /* performance.getEntries* : wrap the three accessors in place. */
  const perf = w.performance as Record<string, unknown> | undefined;
  if (perf) {
    for (const m of ["getEntries", "getEntriesByName", "getEntriesByType"]) {
      const nat = perf[m];
      if (typeof nat !== "function") continue;
      try {
        Object.defineProperty(perf, m, {
          value: function (this: unknown, ...args: unknown[]) {
            const out = Reflect.apply(nat as (...a: unknown[]) => unknown, this, args);
            return Array.isArray(out)
              ? out.map((e) => relabelEntry(e, relabel)).filter((e) => e !== null)
              : out;
          },
          writable: true,
          configurable: true,
        });
      } catch {
        /* sealed performance object: this accessor stays native */
      }
    }
  }

  /* PerformanceObserver: Proxy over the native constructor (construct
     and call), wrapping the callback's entry list. */
  const PO = w.PerformanceObserver;
  if (typeof PO === "function") {
    const wrapCb = (cb: unknown): unknown => {
      if (typeof cb !== "function") return cb;
      return function (this: unknown, list: unknown, obs: unknown) {
        return (cb as (...a: unknown[]) => unknown).call(this, relabelList(list, relabel), obs);
      };
    };
    const wrapped = new Proxy(PO as (...a: unknown[]) => unknown, {
      construct(t, args) {
        args[0] = wrapCb(args[0]);
        return Reflect.construct(t, args);
      },
      apply(t, thisArg, args) {
        args[0] = wrapCb(args[0]);
        return Reflect.apply(t, thisArg, args);
      },
    });
    try {
      Object.defineProperty(w, "PerformanceObserver", {
        value: wrapped,
        writable: true,
        configurable: true,
      });
    } catch {
      /* sealed global: observers stay native */
    }
  }

  /* Error.prepareStackTrace: rewrite engine-route script URLs in
     CallSite.getFileName(). Frames that do not change keep the original
     CallSite object, and a fully unchanged stack is formatted by the
     previously installed hook (native default when none). */
  const E = w.Error as (ErrorConstructor & { prepareStackTrace?: unknown }) | undefined;
  if (E) {
    try {
      const natPrep = E.prepareStackTrace as
        | ((err: Error, sites: CallSiteLike[]) => string)
        | undefined;
      E.prepareStackTrace = (err: Error, sites: CallSiteLike[]): string => {
        let changed = false;
        const mapped = sites.map((cs) => {
          let f: unknown;
          try {
            f = cs.getFileName();
          } catch {
            return cs;
          }
          const r = typeof f === "string" ? frame(f) : f;
          if (r === f) return cs;
          changed = true;
          return new Proxy(cs, {
            get(t, p, rec) {
              if (p === "getFileName") return () => r;
              const v = Reflect.get(t, p, t);
              return typeof v === "function"
                ? (v as (...a: unknown[]) => unknown).bind(t)
                : v;
            },
          }) as CallSiteLike;
        });
        const frames = changed ? mapped : sites;
        if (typeof natPrep === "function") return natPrep(err, frames);
        return defaultStack(err, frames);
      };
    } catch {
      /* sealed Error: stacks stay native */
    }
  }
}

