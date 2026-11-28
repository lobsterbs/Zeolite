/* Runtime eval virtualization (#726, the #725 residual).

   window.location is LegacyUnforgeable, so no runtime hook can
   change what the native location reads return; the rewriter
   renames location reads in served JS to __zl, but a program that
   arrives as a string and is eval'd at runtime (BotGuard's VM,
   eval'd into the adopted /_/bscframe realm) never passes the
   rewriter - its bare location reads kept the committed engine
   origin and the minted attestation named the wrong origin.

   This shim closes that lane for sites that opted into virtual
   origin reporting (#725: __ZL.locationOrigin === "virtual"): it
   replaces the realm's own eval with a Proxy over the native eval
   that pipes string sources through the page-side globals renamer
   (window.__zlRG, published by evalrw.js) before the native eval
   runs them. Non-strings pass through; before the renamer lands,
   on any renamer error, and on every non-gated site the call is
   byte-identical to native eval (fail-closed).

   Honest limits, deliberate:
   - direct eval in the gated page degrades to indirect eval (the
     callee is no longer the %eval% intrinsic), so var hoisting
     lands on the realm global; gated sites only, and BotGuard's
     call is contentWindow.eval, already indirect.
   - new Function and Worker code stay native (documented
     residual, same as before this shim).
   - run 17: the renamer is called with the realm's frame flag
     (w !== w.top). A subframe realm keeps its top/parent.location
     reads native - those name the EMBEDDER's location, and
     renaming them to __zl would flip frame-detection checks
     (top.location === location) that a real browser answers false
     - while its own location reads rename exactly as before.
   - run 17: the fail-closed fallback is PARSE-ONLY. A renamed
     program that throws at runtime propagates the throw like a
     real browser's eval; the old catch retried the ORIGINAL bytes
     and ran a side-effecting program twice (the run-16 degenerate
     attestation class). Only a parse failure of the renamed source
     (SyntaxError) falls back to the native bytes.
   - the Proxy stringifies as "function () { [native code] }" - the
     V8 shape for ANY callable Proxy - while native eval reads
     "function eval() { [native code] }": a toString probe CAN
     tell the substitution. No page-JS seam can make a Proxy
     stringify with a name (only native functions do), so this is
     the lane's documented structural ceiling, weighed in #714's
     ranking. Property reads (name) forward to the native callee.
   - the shim's own marks (__zlEvalShim here, __zlRG in evalrw.js)
     install non-enumerable: an enumerable alien global would
     surface in Object.keys(window), which no real browser has. */

export function applyEvalShim(
  w: Record<string, unknown>,
  originMode?: "virtual" | "native",
  load: (u: string) => Promise<unknown> = (u) => import(u),
): void {
  if (originMode !== "virtual") return; /* site gate: #725 opt-in only */
  if (w.__zlEvalShim) return; /* once per realm */
  const nat = w.eval;
  if (typeof nat !== "function") return;
  /* The asset base: emit_injections gives the bootstrap an
     engine-origin-absolute src, so the sibling module URL derives
     from the running script's own src. No currentScript (async
     load, a sealed realm): stay fully native. */
  let src = "";
  try {
    const cs = (w.document as { currentScript?: { src?: string } } | undefined)?.currentScript;
    if (cs && typeof cs.src === "string" && cs.src !== "") src = cs.src;
  } catch {
    return;
  }
  if (!src) return;
  try {
    load(new URL("evalrw.js", src).href).catch(() => {});
  } catch {
    return; /* no dynamic import in the realm: stay native */
  }
  /* #726 run 17: the realm's frame flag rides every rename call.
     A subframe realm's top/parent.location reads must stay native
     (the embedder's location, not this realm's own __zl), so its
     frame-detection checks answer like a real browser. A realm
     whose top read is sealed or absent keeps top mode, the
     pre-run-17 rename set. */
  let frame = false;
  try {
    const t = (w as { top?: unknown }).top;
    frame = t !== undefined && w !== t;
  } catch {
    /* sealed: top mode */
  }
  const wrapped = new Proxy(nat, {
    apply(target: typeof nat, _thisArg: unknown, args: unknown[]) {
      const rg = w.__zlRG as ((js: string, frame?: boolean) => string) | undefined;
      const s = args[0];
      if (typeof s !== "string" || typeof rg !== "function") {
        return Reflect.apply(target, w, args);
      }
      let renamed: string;
      try {
        renamed = rg(s, frame);
      } catch {
        return Reflect.apply(target, w, args); /* fail closed */
      }
      try {
        return Reflect.apply(target, w, [renamed, ...args.slice(1)]);
      } catch (e) {
        /* Parse-only fallback (#726 run 17): a renamed program that
           throws at RUNTIME must never re-run the original bytes - a
           side-effecting program would execute twice and corrupt
           whatever it accumulated (the run-16 degenerate token
           class). Only a parse failure of the renamed source falls
           back to the native bytes; runtime throws propagate like
           a real browser's eval. */
        if (e instanceof SyntaxError) return Reflect.apply(target, w, args);
        throw e;
      }
    },
  });
  /* Non-enumerable, like every other shim mark: an enumerable alien
     key would surface in Object.keys(window) - no real browser has
     one. A realm that cannot take the mark keeps native eval. */
  try {
    Object.defineProperty(w, "__zlEvalShim", { value: true, configurable: true });
  } catch {
    return;
  }
  try {
    w.eval = wrapped;
  } catch {
    /* a non-writable realm global keeps native eval */
    try {
      Object.defineProperty(w, "__zlEvalShim", { value: false, configurable: true });
    } catch {
      /* sealed mark: the once gate stays armed, eval stays native */
    }
  }
}
