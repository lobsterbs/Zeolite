/* Runtime location-read dispatch for alias receivers (the #726 residual,
   ScramJet wrap.ts parity). The #235 globals pass renames location reads on
   the six known receivers and bare scope-resolved reads, but an ALIAS
   receiver (var w = window; w.location) is unknowable at rewrite time, so the
   renamer re-targets those reads to __zlLocation and this module resolves
   them at runtime: reads on THIS realm's window or document report the
   virtual location view (__zl, #236), reads on any other receiver keep that
   receiver's own native location semantics (the same runtime dispatch
   ScramJet ships as $scramjet__location).
   - the accessor is non-enumerable and non-configurable (a page cannot delete
     or replace it); the dispatch key differs from the native "location" name,
     so the native fallback inside the getter can never re-enter the accessor.
   - the reflection builtins that would list the key (getOwnPropertyNames,
     getOwnPropertySymbols, Reflect.ownKeys, getOwnPropertyDescriptors) are
     wrapped to filter it off Object.prototype only; every other target keeps
     its exact native answer. Each wrapper is a Proxy over the native callee:
     toString is the spec-mandated callable-Proxy shape (the eval-shim test-9
     ceiling), never the native function text.
   - fail-closed: without __zl (no entry route, or a page that deleted it) the
     window branch falls back to the native location; a sealed
     Object.prototype or Object leaves the realm without the dispatch and
     renamed alias reads then resolve undefined, the honest degraded shape
     (Chromium seals neither before the bootstrap runs, and the bootstrap
     precedes page scripts by contract).
   - renamed reads reach every realm the globals pass serves: page bodies,
     inline scripts and the eval renamer's output. Worker bodies never run the
     globals pass (specifier pass only), so worker realms need no dispatch.
 */

/* Lockstep with crates/rewriter/src/js/globals.rs (ZLPL_BRACKET). */
const KEY = "__zlLocation";

export function applyLocMap(w: Record<string, unknown>): void {
  const O = w.Object as unknown as (ObjectConstructor & Record<string, unknown>) | undefined;
  const OP = O?.prototype as unknown;
  const doc = w.document;
  if (!O || !OP) return;

  const zl = (): { href: string } | undefined =>
    w.__zl as { href: string } | undefined;

  try {
    O.defineProperty(OP, KEY, {
      get(this: unknown): unknown {
        if (this === w || this === doc) {
          return zl() ?? (this as { location?: unknown }).location;
        }
        return (this as { location?: unknown }).location;
      },
      set(this: unknown, v: unknown): void {
        const z = zl();
        if ((this === w || this === doc) && z !== undefined) {
          z.href = v as string;
          return;
        }
        (this as { location?: unknown }).location = v;
      },
      configurable: false,
      enumerable: false,
    });
  } catch {
    /* sealed prototype: the realm keeps fully native reads */
  }

  /* #714: ancestorOrigins is a native Location.prototype getter that no
     rename reaches, and in a proxied pane it lists the REAL embedder
     origin ("https://<shell>"), which contradicts the committed virtual
     page and is readable without touching top or parent. A committed
     page has no ancestors, so report the virtual view. Without __zl (no
     entry route, or a page that deleted it) the native answer stays, the
     honest degraded shape. Fresh object per read: a page that mutates
     the list cannot leave a doctored one for the next reader. */
  const LP = (w as { Location?: { prototype?: object } }).Location?.prototype;
  if (LP) {
    const native = O.getOwnPropertyDescriptor(LP, "ancestorOrigins") as
      | { get?: (this: unknown) => unknown }
      | undefined;
    try {
      O.defineProperty(LP, "ancestorOrigins", {
        get(this: unknown): unknown {
          if (zl() === undefined && native?.get) return native.get.call(this);
          return {
            length: 0,
            item: (): null => null,
            contains: (): boolean => false,
            [Symbol.iterator]: (): IterableIterator<string> =>
              [][Symbol.iterator]() as IterableIterator<string>,
          };
        },
        configurable: true,
        enumerable: true,
      });
    } catch {
      /* sealed Location.prototype: the realm keeps the native list */
    }
  }

  /* Hide the dispatch key from reflection enumerations of
     Object.prototype (ScramJet's isShimKey filter, tightened to one
     key and one target). */
  const hide = (v: unknown): boolean => v !== KEY;
  const onOP = (t: unknown): boolean => t === OP;
  const wrapNames = (holder: Record<string, unknown>, name: string): void => {
    try {
      const native = holder[name] as ((t: unknown) => unknown) | undefined;
      if (typeof native !== "function") return;
      const p = new Proxy(native, {
        apply(t, _th, args) {
          const out = Reflect.apply(t, undefined, args);
          return onOP(args[0]) && Array.isArray(out) ? out.filter(hide) : out;
        },
      });
      O.defineProperty(holder, name, { value: p, writable: true, configurable: true });
    } catch {
      /* sealed Object: the key stays listed, reads still dispatch */
    }
  };
  wrapNames(O as unknown as Record<string, unknown>, "getOwnPropertyNames");
  wrapNames(O as unknown as Record<string, unknown>, "getOwnPropertySymbols");
  try {
    const R = w.Reflect as unknown as Record<string, unknown> | undefined;
    const ownKeys = R?.ownKeys as ((t: unknown) => unknown) | undefined;
    if (R && typeof ownKeys === "function") {
      const p = new Proxy(ownKeys, {
        apply(t, _th, args) {
          const out = Reflect.apply(t, undefined, args);
          return onOP(args[0]) && Array.isArray(out)
            ? (out as unknown[]).filter(hide)
            : out;
        },
      });
      R.ownKeys = p;
    }
    const gopd = (O as Record<string, unknown>).getOwnPropertyDescriptors as
      | ((t: unknown) => Record<string | symbol, unknown>)
      | undefined;
    if (typeof gopd === "function") {
      const p = new Proxy(gopd, {
        apply(t, _th, args) {
          const out = Reflect.apply(t, undefined, args);
          if (out && typeof out === "object" && onOP(args[0])) {
            delete out[KEY];
          }
          return out;
        },
      });
      O.defineProperty(O, "getOwnPropertyDescriptors", { value: p, writable: true, configurable: true });
    }
  } catch {
    /* Reflect stays native: the key stays visible there */
  }
}
