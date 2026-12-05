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
     wrapped to filter it off Object.prototype, and to filter the __zl*
     string marks (__ZL, __zl, __zlVO, __zlAnc, __zlRG, __zlEvalShim, the
     __zlp class) off the realm window: getOwnPropertyNames lists
     non-enumerables, so the shim marks are visible there otherwise
     (bscframe row 13 tamper signal). Every other target keeps its exact
     native answer. Each wrapper is a Proxy over the native callee:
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

/* Lockstep with crates/rewriter/src/js/globals.rs (ZLPL_BRACKET).
   #714: a WELL-KNOWN SYMBOL, not a string. A string key on
   Object.prototype is a first-order tamper signal ("__zlLocation"
   in Object.prototype is true here, false in every real browser);
   a Symbol.for key is invisible to `in`/`hasOwnProperty` with the
   string spelling, and the reflection wrappers below already
   filter it from the symbol enumerations. */
const KEY = Symbol.for("__zlLocation");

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

  /* #714: ancestorOrigins is NOT here. Measured in Chromium: it is an
     own accessor on the location instance with configurable false
     (redefine throws, delete returns false), and absent from
     Location.prototype, so no object-level virtualization can reach it.
     A read only changes through the rewriter renaming the receiver. */

  /* Hide the dispatch key from reflection enumerations of
     Object.prototype (ScramJet's isShimKey filter, tightened to one
     key), and hide the __zl* shim marks when the target is the realm
     window (bscframe row 13: getOwnPropertyNames lists the
     non-enumerable marks, a tamper signal BotGuard reads). Every
     other target keeps its exact native answer. */
  const isZlMark = (v: unknown): boolean =>
    typeof v !== "string" || (!v.startsWith("__zl") && !v.startsWith("__ZL"));
  const hide = (v: unknown): boolean => v !== KEY && isZlMark(v);
  const onOP = (t: unknown): boolean => t === OP;
  const onWin = (t: unknown): boolean => t === w;
  const filtered = (t: unknown): boolean => onOP(t) || onWin(t);
  const wrapNames = (holder: Record<string, unknown>, name: string): void => {
    try {
      const native = holder[name] as ((t: unknown) => unknown) | undefined;
      if (typeof native !== "function") return;
      const p = new Proxy(native, {
        apply(t, _th, args) {
          const out = Reflect.apply(t, undefined, args);
          return filtered(args[0]) && Array.isArray(out) ? out.filter(hide) : out;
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
          return filtered(args[0]) && Array.isArray(out)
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
          if (out && typeof out === "object" && filtered(args[0])) {
            delete out[KEY];
            if (onWin(args[0])) {
              for (const k of Object.keys(out)) {
                if (!isZlMark(k)) delete out[k];
              }
            }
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
