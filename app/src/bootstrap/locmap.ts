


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
