/* Page-side globals renamer for the runtime eval shim (#726).

   The #725 wave left bare location reads in runtime-eval'd strings
   native: a program that arrives as a string and is eval'd into a
   proxied realm never passes the rewriter, so its location reads
   kept the committed engine origin. This module is the lazy
   page-side half: the bootstrap's eval shim imports it from the
   engine asset base when a site opted into virtual origin
   reporting (#725); it initializes the SAME wasm rewriter the
   worker uses (the sibling-fetched rewriter_wasm_bg.wasm) and
   publishes window.__zlRG, a fail-closed renamer.

   #726 run 17: the published callable takes a second, optional
   frame flag. The shim passes w !== w.top, so a subframe realm
   (the BotGuard VM's adopted /_/bscframe realm) keeps its
   top/parent.location reads native: those name the EMBEDDER's
   location, and renaming them to __zl would flip frame-detection
   checks (top.location === location) that a real browser answers
   false for every subframe. The publish itself is non-enumerable
   (defineProperty): an enumerable alien global is a first-order
   fingerprint tell (Object.keys(window) on a real browser never
   lists it).

   #708/#714: a third, optional sentinel flag selects the
   sentinel-realm pass - bare top/parent reads rename to __zlAnc
   (the bootstrap's stand-in; window.top/parent are
   [LegacyUnforgeable], so the rename is the only channel), whose
   location is a SEPARATE object from __zl, so top.location ===
   location stays false (the run-16 frame lie must not return).

   Deliberately no other surface: URL literals stay untouched (the
   page realm must never mint keyed routes - an unkeyed route is
   refused fail-closed at decode and would break the eval'd
   program's fetches), so this exposes the globals pass only, the
   exact location-read renames a served script body gets. */
import init, { rewriteGlobals, rewriteGlobalsFrame, rewriteGlobalsSentinel } from "./rewriter_wasm/rewriter_wasm.js";

init().then(
  () => {
    const rg = (js: string, frame?: boolean, sentinel?: boolean): string => {
      try {
        return sentinel
          ? rewriteGlobalsSentinel(js)
          : frame
            ? rewriteGlobalsFrame(js)
            : rewriteGlobals(js);
      } catch {
        return js; /* fail closed: the program runs native */
      }
    };
    try {
      /* globalThis, not self: the same object in every browser realm
         (window, workers) and reachable in test environments. */
      Object.defineProperty(globalThis, "__zlRG", {
        value: rg,
        configurable: true,
        enumerable: false,
      });
    } catch {
      /* sealed global: the shim stays passthrough */
    }
  },
  () => {
    /* init failure leaves __zlRG unset: the shim stays passthrough */
  },
);
