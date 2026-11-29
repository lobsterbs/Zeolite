/* Runtime eval virtualization (#726, the #725 residual).

   window.location is LegacyUnforgeable, so no runtime hook can
   change what the native location reads return; the rewriter
   renames location reads in served JS to __zl, but a program that
   arrives as a string and is eval'd at runtime (BotGuard's VM,
   eval'd into the adopted /_/bscframe realm) never passes the
   rewriter - its bare location reads kept the committed engine
   origin and the minted attestation named the wrong origin.

   This shim closes that lane for sites that opted into virtual
   origin reporting (#725: __ZL.locationOrigin === "virtual") AND
   armed the run-18 key (#726: __ZL.evalShim === "on", from the
   eval-shim siteconfig entry; the lane ships disarmed by
   default, armed today only for accounts.google.com, run 20): it
   replaces the realm's own eval with a Proxy over the native eval
   that pipes string sources through the page-side globals renamer
   (window.__zlRG, published by evalrw.js) before the native eval
   runs them. Non-strings pass through; before the renamer lands,
   on any renamer error, and on every non-gated site the call is
   byte-identical to native eval (fail-closed).

   Honest limits, deliberate:
   - run 20: the lane is ARMED for accounts.google.com only;
     every other site keeps the "off" default. The run-17 404
     conviction (the evalrw glue's sibling wasm fetch resolving
     against the page's virtual origin) is exonerated on the
     current pin: the renamer assets live on the content origin
     and the page realm fetches them cross-origin, outside the
     worker decode chain entirely (live 200s, zero resource
     failures). The MI613e refusal persisted proxy-only until
     the Trusted Types seam below existed.
   - run 19 (the DeepWiki conviction): a TT-gated loader hands
     this shim TrustedScript objects - Chromium exposes
     trustedTypes, the loader mints with policy.createScript and
     native eval unwraps the mint on call - so the string lane
     never fired and THE MINT WAS NEVER RENAMED ON ANY RUN. The
     seam wraps trustedTypes.createPolicy so the returned
     policy's createScript pipes string sources through __zlRG
     before the native mint; trustedTypes stays visible (unlike
     ScramJet, which deletes the API so the loader falls back to
     plain strings); every wrapper is a Proxy over the native
     callee (native-code toString) and the factory shadow is a
     non-enumerable own property. Member reads rename exactly like
     identifier reads on the six receivers (window, self,
     globalThis, document, top, parent); reads on OTHER receivers
     (contentWindow.location, a captured reference) stay native,
     and a comparing loader could still detect the createPolicy
     substitution (today's does not compare).
   - direct eval in the gated page LOSES ITS ENCLOSING SCOPE
     (node-proven): direct-eval semantics apply only when the
     callee is the original %eval% intrinsic, so under this
     wrapper a syntactically direct eval runs in global scope -
     local reads break and local writes leak to the realm
     global. Spec-guaranteed while intercepting; no fail-closed
     path undoes it. BotGuard's own call is contentWindow.eval
     (already indirect), but instrumented-VM bridge snippets
     synthesized from interpreter state are direct evals.
   - run 20 (the Function seam): window.Function is shadowed by
     a Proxy over the native intrinsic (apply and construct
     traps) that renames the BODY argument through __zlRG with
     the realm's frame flag; a call whose parameter arguments
     name a receiver or a location member skips native (the
     conservative skip: the renamer sees the body in isolation,
     so a shadowing parameter binding must stay native). Workers
     stay native, and Function.prototype.constructor still names
     the NATIVE intrinsic - (function(){}).constructor("...")
     escapes, the same derived-constructor escape as eval.
   - run 20 (the mint race): the eager import chain is three
     serialized fetches (evalrw.js, rewriter_wasm.js,
     rewriter_wasm_bg.wasm) plus an async compile; a mint that
     beats the init fail-closes to native PERMANENTLY (the minted
     object never passes the seam again). The shim cannot wait
     (wasm init is async by nature), so it issues a rel=preload
     link for the wasm at install time, starting the byte fetch
     in parallel with the module chain and collapsing the window
     to the compile alone. No DOM head or a sealed document keeps
     the plain chain (fail-closed).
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
  evalShim?: "on" | "off",
  load: (u: string) => Promise<unknown> = (u) => import(u),
): void {
  /* site gate: #725 opt-in plus the run-18 disarm key - the
     wrapper installs only when BOTH read armed. */
  if (originMode !== "virtual" || evalShim !== "on") return;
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
  /* #726 run 20 (the mint race): the renamer's readiness gates
     every rename. The eager import chain is three serialized
     fetches (evalrw.js -> rewriter_wasm.js -> rewriter_wasm_bg.wasm)
     plus an async compile, and a loader that mints early in the
     page's own realm can beat the init; a lost mint is PERMANENT
     (the minted object never passes the seam again, so its reads
     stay native forever). The shim cannot wait - wasm init is
     async by nature - so it starts the wasm byte fetch in PARALLEL
     with the module chain: a rel=preload link issued at install
     time puts the bytes in the HTTP cache before the glue's own
     fetch runs, collapsing the window to the compile alone.
     Fail-closed: no DOM head, a sealed document, or a createElement
     failure leaves the plain import chain exactly as it was. */
  try {
    const doc = w.document as
      | {
          head?: { appendChild?: (n: unknown) => void } | null;
          createElement?: (
            t: string,
          ) => { setAttribute?: (k: string, v: string) => void } | null;
        }
      | undefined;
    const head = doc?.head;
    const mk = doc?.createElement;
    if (
      head &&
      typeof head.appendChild === "function" &&
      typeof mk === "function"
    ) {
      const link = mk.call(doc, "link");
      if (link && typeof link.setAttribute === "function") {
        link.setAttribute("rel", "preload");
        link.setAttribute("as", "fetch");
        link.setAttribute("crossorigin", "anonymous");
        link.setAttribute("href", new URL("rewriter_wasm_bg.wasm", src).href);
        head.appendChild(link);
      }
    }
  } catch {
    /* no DOM access: the plain import chain still warms the lane */
  }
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
  /* #726 run 19 (the DeepWiki conviction): the mint program can
     arrive through the Trusted Types lane. Chromium exposes
     trustedTypes in this realm, so a TT-gated loader mints its
     realm-eval program with policy.createScript and hands the eval
     shim a TrustedScript - not a string - which the string lane
     passed through untouched: the mint was never renamed on any
     run. Close the lane at the source: wrap
     trustedTypes.createPolicy so the returned policy's createScript
     pipes string sources through __zlRG before the native mint.
     trustedTypes stays visible (unlike ScramJet, which deletes the
     API wholesale and lets the loader fall back to plain strings);
     every wrapper here is a Proxy over the native callee, so each
     stringifies as native code. Fail-closed: a missing renamer, a
     non-string input, or any wrap error keeps byte-identical
     native behavior; the parse-only fallback matches the eval
     lane's contract (a mint failure of the renamed source falls
     back to the original bytes, anything else propagates). */
  try {
    const tt = (w as { trustedTypes?: Record<string, unknown> }).trustedTypes;
    if (tt && typeof tt.createPolicy === "function") {
      const natCP = tt.createPolicy.bind(tt);
      const wrappedCP = new Proxy(tt.createPolicy, {
        apply(_target: unknown, _thisArg: unknown, args: unknown[]) {
          const policy = Reflect.apply(natCP, tt, args) as Record<string, unknown> | undefined;
          if (!policy || typeof policy.createScript !== "function") return policy;
          const natCS = (policy.createScript as (...a: unknown[]) => unknown).bind(policy);
          const wrappedCS = new Proxy(policy.createScript, {
            apply(_t: unknown, _ia: unknown, csArgs: unknown[]) {
              const rg = w.__zlRG as ((js: string, frame?: boolean) => string) | undefined;
              const src = csArgs[0];
              if (typeof src !== "string" || typeof rg !== "function") {
                return Reflect.apply(natCS, policy, csArgs);
              }
              let renamed: string;
              try {
                renamed = rg(src, frame);
              } catch {
                return Reflect.apply(natCS, policy, csArgs); /* fail closed */
              }
              try {
                return Reflect.apply(natCS, policy, [renamed, ...csArgs.slice(1)]);
              } catch (e) {
                if (e instanceof SyntaxError) return Reflect.apply(natCS, policy, csArgs);
                throw e;
              }
            },
          });
          return new Proxy(policy, {
            get(pt: Record<string, unknown>, prop: string | symbol) {
              if (prop === "createScript") return wrappedCS;
              return Reflect.get(pt, prop);
            },
          });
        },
      });
      /* An own non-enumerable property shadows the prototype method
         without surfacing in Object.keys on the factory. */
      Object.defineProperty(tt, "createPolicy", { value: wrappedCP, configurable: true });
    }
  } catch {
    /* trustedTypes unreadable or the factory sealed: the TT lane
       stays native (fail-closed). */
  }
  /* #726 run 20 (the Function lane): new Function(...) is the
     one remaining string-execution intrinsic a runtime mint can
     take - the eval and TrustedScript lanes close below/above -
     and its program body is the same class of source the renamer
     covers for served script bodies. The seam shadows
     window.Function with a Proxy over the native intrinsic (apply
     AND construct traps; property reads forward, so name and
     toString keep the native shape) and renames the BODY argument
     - the last one - through __zlRG with the realm's frame flag.
     Conservative skip: a call whose parameter arguments name a
     receiver or a location member (window, self, globalThis,
     document, top, parent, location, URL, documentURI, baseURI)
     stays native - the renamer analyzes the body in isolation, so
     a shadowing parameter binding must keep its native read.
     Fail-closed everywhere: a missing renamer, a non-string body,
     a renamer throw, or any wrap error keeps byte-identical
     native behavior, and the parse-only fallback matches the eval
     lane's contract. Honest residual, inherent to any shadow:
     Function.prototype.constructor still names the NATIVE
     intrinsic (touching the prototype chain would break every
     constructed function in the realm), so
     (function(){}).constructor("...") escapes the seam - the same
     derived-constructor escape already documented for eval. */
  try {
    const natF = w.Function as ((...a: unknown[]) => unknown) | undefined;
    if (typeof natF === "function") {
      const shadowTokens =
        /\b(?:location|window|self|globalThis|document|top|parent|URL|documentURI|baseURI)\b/;
      const renameFArgs = (args: unknown[]): unknown[] => {
        const rg = w.__zlRG as ((js: string, frame?: boolean) => string) | undefined;
        if (typeof rg !== "function") return args;
        for (let i = 0; i + 1 < args.length; i++) {
          if (typeof args[i] !== "string" || shadowTokens.test(args[i] as string)) {
            return args; /* a shadowing parameter list stays native */
          }
        }
        const body = args[args.length - 1];
        if (typeof body !== "string") return args;
        let renamed: string;
        try {
          renamed = rg(body, frame);
        } catch {
          return args; /* fail closed */
        }
        return args.slice(0, -1).concat(renamed);
      };
      const wrappedF = new Proxy(natF, {
        apply(target: typeof natF, _thisArg: unknown, args: unknown[]) {
          const ra = renameFArgs(args);
          if (ra === args) return Reflect.apply(target, w, args);
          try {
            return Reflect.apply(target, w, ra);
          } catch (e) {
            if (e instanceof SyntaxError) return Reflect.apply(target, w, args);
            throw e;
          }
        },
        construct(target: typeof natF, args: unknown[]) {
          const ra = renameFArgs(args);
          if (ra === args) return Reflect.construct(target, args);
          try {
            return Reflect.construct(target, ra);
          } catch (e) {
            if (e instanceof SyntaxError) return Reflect.construct(target, args);
            throw e;
          }
        },
      });
      const natDesc = Object.getOwnPropertyDescriptor(w, "Function");
      Object.defineProperty(w, "Function", {
        value: wrappedF,
        writable: true,
        configurable: true,
        enumerable: natDesc?.enumerable ?? false,
      });
    }
  } catch {
    /* Function unreadable or the realm global sealed: the lane
       stays native (fail-closed). */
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
