

type AnyRecord = Record<string, unknown>;
type Callable = (...a: unknown[]) => unknown;

const JS_ESSENCES = new Set([
  "",
  "module",
  "application/javascript",
  "text/javascript",
  "application/ecmascript",
  "text/ecmascript",
  "application/x-javascript",
  "text/javascript1.5",
]);


function isScriptType(t: unknown): boolean {
  if (t == null) return true;
  if (typeof t !== "string") return false;
  return JS_ESSENCES.has(t.trim().toLowerCase());
}

export function applySCTextShim(
  w: AnyRecord,
  originMode?: "virtual" | "native",
  evalShim?: "on" | "off",
): void {
  
  if (originMode !== "virtual" || evalShim !== "on") return;
  if (w.__zlSCTShim) return; /* once per realm */
  const SE = w.HTMLScriptElement as (new () => object) | undefined;
  const NP = w.Node as { prototype?: object } | undefined;
  const sep = SE?.prototype;
  const npp = NP?.prototype;
  if (!sep || !npp) return;
  
  let frame = false;
  try {
    const t = w.top;
    frame = t !== undefined && w !== t;
  } catch {
    /* sealed: top mode */
  }
  const originals = new WeakMap<object, string>();
  const trap = (target: object, key: string): boolean => {
    const desc = Object.getOwnPropertyDescriptor(target, key);
    if (!desc || typeof desc.get !== "function" || typeof desc.set !== "function") {
      return false;
    }
    const natGet = desc.get as Callable;
    const natSet = desc.set as Callable;
    const setP = new Proxy(natSet, {
      apply(_t, thisArg, args) {
        try {
          const el = thisArg as object;
          const value = args[0];
          const rg = w.__zlRG;
          if (
            el instanceof SE &&
            typeof value === "string" &&
            value !== "" &&
            typeof rg === "function" &&
            isScriptType(Reflect.get(el, "type"))
          ) {
            let renamed: unknown;
            try {
              renamed = (rg as Callable)(value, frame);
            } catch {
              return Reflect.apply(natSet, thisArg, args);
            }
            if (typeof renamed === "string" && renamed !== value) {
              originals.set(el, value);
              try {
                return Reflect.apply(natSet, thisArg, [renamed]);
              } catch (e) {
                originals.delete(el);
                throw e;
              }
            }
          }
        } catch {
          
        }
        return Reflect.apply(natSet, thisArg, args);
      },
    });
    const getP = new Proxy(natGet, {
      apply(_t, thisArg, _args) {
        try {
          if (originals.has(thisArg as object)) {
            return originals.get(thisArg as object);
          }
        } catch {
          /* non-object receiver: native */
        }
        return Reflect.apply(natGet, thisArg, []);
      },
    });
    try {
      Object.defineProperty(target, key, {
        get: getP,
        set: setP,
        configurable: true,
        enumerable: desc.enumerable,
      });
    } catch {
      return false; /* non-configurable native: stay native */
    }
    return true;
  };
  
  const ownTC = trap(sep, "textContent");
  const alias = trap(sep, "text");
  const nodeTC = ownTC ? false : trap(npp, "textContent");
  const installed = ownTC || alias || nodeTC;
  try {
    Object.defineProperty(w, "__zlSCTShim", { value: installed, configurable: true });
  } catch {
    /* sealed global: the traps above still run */
  }
}
