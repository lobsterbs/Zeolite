/* Runtime script-text virtualization (the ScramJet-proven #708 lane). The #726
   eval shim covers eval, the Function constructor and Trusted Types mints. A
   program arriving as the TEXT of a page-created script element passes none of
   them: the write is a plain accessor call the rewriter never saw, so the
   payload executes with NATIVE location reads at the committed engine origin.
   ScramJet proved the lane BotGuard-critical: their January 2026
   accounts.google.com hack fell only after commit 79b4e449 (2026-05-24) trapped
   HTMLScriptElement.prototype.textContent alongside Node.prototype.textContent
   (Chromium gives HTMLScriptElement its own accessor, so a Node-only trap is
   shadowed and own-descriptor text executes unrewritten); they then deleted
   both hacks (9763d2a4).
   Closes the lane for sites that armed the #726 keys (locationOrigin ===
   "virtual" AND evalShim === "on"): the SAME eval-shim arm, no new key. For
   script elements only, the textContent and text setters pipe string values
   through the page-side globals renamer (window.__zlRG, published by evalrw.js)
   before the native accessor stores them; the getters return the ORIGINAL text,
   so a read-back probe sees the bytes it wrote. The rename is the exact globals
   pass a served script body gets, with the realm's frame flag.
   Deliberate limits: innerHTML-inserted scripts never execute (the fragment
   parser marks them non-executable). A payload appended as a child NODE
   bypasses this seam (ScramJet does not trap that either; BotGuard writes
   textContent). The readiness race is the eval lane's: a set before __zlRG
   publishes fail-closes to native bytes; the setter binds late (reads __zlRG at
   call time), so later sets rename. Element-type gate: only
   executable-JavaScript types rename (absent/empty, "module", a JS MIME
   essence); data blocks keep their bytes. The WeakMap stores the last SET
   value, so node surgery leaves a stale read-back. Cross-realm elements fail
   the instanceof gate and stay native (their realm's bootstrap owns them).
 */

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

/* A <script type> value that denotes executable JavaScript, per the
   WHATWG script-type rules (null/absent/empty = classic, "module",
   else a JavaScript MIME essence). ScramJet's same-day fix e328faaf
   replaced their sloppy regex with the same shape. */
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
  /* site gate: the #725 opt-in plus the #726 arm key, the same pair
     the eval shim reads; no new siteconfig entry. */
  if (originMode !== "virtual" || evalShim !== "on") return;
  if (w.__zlSCTShim) return; /* once per realm */
  const SE = w.HTMLScriptElement as (new () => object) | undefined;
  const NP = w.Node as { prototype?: object } | undefined;
  const sep = SE?.prototype;
  const npp = NP?.prototype;
  if (!sep || !npp) return;
  /* #726 run 17 rule: a subframe realm keeps its top/parent.location
     reads native (they name the embedder's location); the frame flag
     rides every rename call exactly like the eval lane. */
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
          /* a receiver we do not reason about: byte-identical native */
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
  /* Chromium shape: HTMLScriptElement.prototype carries its own
     textContent (the ScramJet shadow conviction) plus the IDL
     "text" alias; a build without the own descriptor falls back to
     the Node.prototype trap, whose instanceof gate narrows it to
     script elements. */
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
