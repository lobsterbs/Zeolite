

import { decodePath, engineOwnedPath } from "../codec";

type Relabel = (u: string) => string | null;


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
        
      }
      
      if (engineOwnedPath(rest)) return null;
    }
    return swap(rest);
  };
  return {
    entry: core,
    frame: (u: string): string => core(u) ?? swap(u.slice(engineOrigin().length)),
  };
}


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

