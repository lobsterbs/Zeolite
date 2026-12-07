/* Runtime eval virtualization (#726, the #725 residual).

   Served JS is renamed statically, but a runtime string program
   never passes the rewriter: eval'd into the adopted /_/bscframe
   realm its bare location reads kept the committed engine origin.

   Two gates (#708 run 23):
   - evalShim "on" (siteconfig, site-wide): the renamer warmup
     (the evalrw.js sibling chain plus a wasm preload against
     the mint race), the TrustedScript mint rename (run 19: wrap
     trustedTypes.createPolicy - the loader's programs arrive as
     mints and native eval unwraps them), and the window.Function
     shadow (run 20). None touch eval itself, so all are
     scope-safe and arm page-wide.
   - evalProxy "on" (the SW marks ONLY the /_/bscframe sentinel
     document): the eval Proxy - the ONE scope-breaking seam. A
     syntactically direct eval under it runs in global scope
     (spec-guaranteed; the pin-230 live conviction broke the
     identifier page UI), so it never installs in a page realm.

   Shared contract: fail-closed before the renamer lands, on any
   renamer error, and on every non-gated site; parse-only
   fallback (a runtime throw propagates, never re-runs the bytes);
   renamer calls carry the realm's frame flag (top/parent.location
   stays native); wrappers are Proxies over the native callee
   (native-code toString); marks install non-enumerable.
   #714: the marked sentinel realm additionally defines __zlAnc, the
   frame-ancestor stand-in, and its renamer calls carry the sentinel
   flag so the VM's bare top/parent reads rename to it. The channel
   is the CODE, not the window: window.top/parent are
   [LegacyUnforgeable] own accessors (defineProperty throws - verified
   live on Chromium), so no defineProperty on them can ever work.
   Residuals: derived-constructor escapes and Workers stay
   native. */


import { NativeURL } from "./anchorshim";
import { applyPerfStackShim } from "./perfstack";

/* #714: the frame-ancestor stand-in for the adopted /_/bscframe
   realm. On the split-origin deployment (shell on the embedder
   origin, pane on the engine origin) a native top.location read
   inside the sentinel realm THROWS SecurityError (top is
   cross-origin) and parent.location reads the bare engine root -
   a topology a real single-origin sign-in page never shows, and the
   measured live difference left against ScramJet's ACCEPTED realm
   (issuecomment-7348809838). window.top/parent are
   [LegacyUnforgeable] own accessors - defineProperty on them THROWS
   in real Chromium (verified live; the earlier window-surface
   attempt was dead on arrival) - so the fix lives in the CODE: the
   sentinel-mode renamer pass (rewrite_globals_sentinel) renames bare
   top/parent reads to __zlAnc, and THIS seam defines it: one shared
   stand-in ancestor window (top === parent, like a real direct-child
   frame) whose location is a SEPARATE object from the realm's own
   virtual view, so top.location === location stays false like a real
   browser (the run-16 frame lie must not return). The location
   members report the realm's virtual origin (__zlVO, #725) over the
   native parent path; until the marker lands they report the native
   parent values (same-origin readable, the parent's own topology) -
   never a fabricated origin, and never a throw. Fail-closed: on any
   unreadable native window the stand-in is not defined and the
   renamer keeps the sentinel flag off (the eval Proxy then passes
   the bytes through in frame mode). Scoped by construction: the
   caller installs it only where the SW marked the bscframe sentinel
   document, so page realms and non-gated sites never see __zlAnc.
   #714 gsign-b8: the parent's __zl view is not readable cross-frame
   from the bscframe realm (the pane is cross-origin to it), so the SW
   delivers the parent's virtual path+query through the init splice
   (ZL.ancPath, worker-known truth - the parent client's context at
   serve time). That payload wins over the parent __zl read; both win
   over the native parent members, which remain the fail-closed
   fallback. */
function installAncestorStandIn(w: Record<string, unknown>, ancPath?: string): void {
  let zlWin: Record<string, unknown> | undefined;
  try {
    const natParent = w.parent as Record<string, unknown> | undefined;
    if (!natParent || (natParent as object) === (w as object)) return;
    const natParentLoc = natParent.location as
      | {
          href: string;
          origin: string;
          protocol: string;
          host: string;
          hostname: string;
          port: string;
          pathname: string;
          search: string;
          hash: string;
          assign(u: string): void;
          replace(u: string): void;
          reload(): void;
        }
      | undefined;
    if (!natParentLoc || typeof natParentLoc.href !== "string") return;
    const voOf = (): string | null => {
      const m = w.__zlVO;
      if (typeof m !== "string" || m === "") return null;
      try {
        const u = new NativeURL(m);
        return /^https?:$/.test(u.protocol) ? u.origin : null;
      } catch {
        return null;
      }
    };
    /* #714 gsign-b7: the parent's REAL destination path lives in its
       own virtual view (__zl, seeded from the injected vpath), not on
       the native parent location - a /j/ clean route's native path is
       the opaque engine token, which leaked through top/parent path
       reads in the sentinel realm (https://accounts.google.com/j/<token>
       where a real frame shows /v3/signin/identifier?...). Read the
       parent's __zl lazily at get-time (it may install after this
       realm boots); any unreadable view fails closed to the native
       parent members, never a fabricated path. */
    const parentZl = (): Record<string, unknown> | null => {
      try {
        const pz = natParent.__zl as Record<string, unknown> | undefined;
        if (pz && typeof pz.href === "string") return pz;
      } catch {
        /* cross-origin or sealed parent: native members below */
      }
      return null;
    };
    /* #714 gsign-b8: the SW-delivered parent virtual path (ZL.ancPath,
       hostless, parsed once against a dummy origin - only the path
       members are read, the origin comes from __zlVO). Invalid or
       absent: null, so every path member falls through to the parent
       __zl read, then the native parent path (fail-closed). Path
       precedence: SW payload (worker-known, readable cross-frame) >
       parent __zl (same-origin readable only) > native. */
    let swAnc: [string, string, string] | null = null;
    if (typeof ancPath === "string" && ancPath.startsWith("/")) {
      try {
        const u = new NativeURL(ancPath, "https://zl-anc.invalid");
        swAnc = [u.pathname, u.search, u.hash];
      } catch {
        /* unparseable: no payload */
      }
    }
    const pPath = (): string => {
      if (swAnc) return swAnc[0] + swAnc[1] + swAnc[2];
      const pz = parentZl();
      if (pz) {
        return (
          (typeof pz.pathname === "string" ? pz.pathname : natParentLoc.pathname) +
          (typeof pz.search === "string" ? pz.search : natParentLoc.search) +
          (typeof pz.hash === "string" ? pz.hash : natParentLoc.hash)
        );
      }
      return natParentLoc.pathname + natParentLoc.search + natParentLoc.hash;
    };
    const hostOf = (vo: string): string => vo.slice(vo.indexOf("//") + 2);
    /* The virtualized parent location: origin members report the
       virtual origin once __zlVO lands, the native parent values
       before that; path members report the parent's virtual view
       (the real destination path) when present, else the native
       parent values (paths are real; hosts are the #418
       LegacyUnforgeable class). */
    const zlLoc = {
      get href(): string {
        const vo = voOf();
        return vo !== null ? vo + pPath() : natParentLoc.href;
      },
      set href(v: string) {
        natParentLoc.href = v;
      },
      get origin(): string {
        return voOf() ?? natParentLoc.origin;
      },
      get protocol(): string {
        const vo = voOf();
        return vo !== null ? vo.split("//")[0] : natParentLoc.protocol;
      },
      get host(): string {
        const vo = voOf();
        return vo !== null ? hostOf(vo) : natParentLoc.host;
      },
      get hostname(): string {
        const vo = voOf();
        return vo !== null ? hostOf(vo).split(":")[0] : natParentLoc.hostname;
      },
      get port(): string {
        const vo = voOf();
        if (vo === null) return natParentLoc.port;
        const h = hostOf(vo);
        const c = h.indexOf(":");
        return c < 0 ? "" : h.slice(c + 1);
      },
      get pathname(): string {
        if (swAnc) return swAnc[0];
        const pz = parentZl();
        return pz && typeof pz.pathname === "string" ? pz.pathname : natParentLoc.pathname;
      },
      get search(): string {
        if (swAnc) return swAnc[1];
        const pz = parentZl();
        return pz && typeof pz.search === "string" ? pz.search : natParentLoc.search;
      },
      get hash(): string {
        if (swAnc) return swAnc[2];
        const pz = parentZl();
        return pz && typeof pz.hash === "string" ? pz.hash : natParentLoc.hash;
      },
      assign(u: string): void {
        natParentLoc.assign(u);
      },
      replace(u: string): void {
        natParentLoc.replace(u);
      },
      reload(): void {
        natParentLoc.reload();
      },
      toString(): string {
        return (this as { href: string }).href;
      },
    } as unknown as Record<string, unknown>;
    zlWin = {
      get location(): unknown {
        return zlLoc;
      },
      set location(v: unknown) {
        natParentLoc.href = String(v);
      },
      closed: false,
      length: 0,
      postMessage(msg: unknown, targetOrigin: string, ...rest: unknown[]): void {
        (natParent.postMessage as ((...a: unknown[]) => void) | undefined)?.call(
          natParent,
          msg,
          targetOrigin,
          ...rest,
        );
      },
    } as unknown as Record<string, unknown>;
    zlWin.window = zlWin;
    zlWin.self = zlWin;
    zlWin.frames = zlWin;
    zlWin.parent = zlWin;
    zlWin.top = zlWin;
  } catch {
    return; /* any unreadable native window: no stand-in, renames stay off */
  }
  try {
    Object.defineProperty(w, "__zlAnc", {
      value: zlWin,
      configurable: true,
      enumerable: false,
    });
  } catch {
    /* a sealed realm keeps native eval renames only */
  }
}

/* The identifier surface the renamer rewrites. A program that names
   none of these renames to itself, so every lane can skip the wasm
   parse entirely: BotGuard's VM evals small snippets in a tight loop
   and the per-eval parse is what starves its sampler. Shared so the
   eval lane and the Function lane cannot drift apart. */
const RENAME_TOKENS =
  /\b(?:location|window|self|globalThis|document|top|parent|URL|documentURI|baseURI)\b/;

export function applyEvalShim(
  w: Record<string, unknown>,
  originMode?: "virtual" | "native",
  evalShim?: "on" | "off",
  evalProxy?: "on" | "off",
  load: (u: string) => Promise<unknown> = (u) => import(u),
  evalShimRenamer?: "on" | "off",
  evalRewrite?: "on" | "off",
  evalSentinel?: "on" | "off",
  /* #714 gsign-b8: the SW-delivered parent virtual path+query (ZL.ancPath),
     present only on the SW-marked bscframe sentinel document. */
  ancPath?: string,
): void {
  /* site gate: #725 opt-in plus the arm keys. The legacy eval-shim
     key arms every seam page-wide; the split renamer key (#708 run
     28 per-seam bisect) arms only the warmup below, and the eval
     Proxy at the bottom still requires the SW's bscframe-sentinel
     document mark, so a page realm never wraps eval. */
  if (originMode !== "virtual") return;
  /* #wave2 rows 11/12: the perf/stack relabel seam arms on its own
     siteconfig key (perf-stack "on"), riding the window.__ZL init mark
     page-wide for gated sites - independent of the eval lanes below,
     so it installs even where every eval seam is disarmed. Fail-closed:
     an unreadable init mark leaves the seam off. */
  try {
    const zl = (w as { __ZL?: { perfStack?: string } }).__ZL;
    if (zl && zl.perfStack === "on") applyPerfStackShim(w);
  } catch {
    /* unreadable init: the seam stays off */
  }
  const pageShim = evalShim === "on";
  /* #726/#708: the eval-rewrite lane (the AST call-site wrap)
     arms the same warmup plus the synchronous __zlRG stub below. */
  if (!pageShim && evalShimRenamer !== "on" && evalRewrite !== "on") return;
  if (w.__zlEvalShim) return; /* once per realm */
  /* #714 bluetooth lane: the API is policy-denied in this realm by
     construction (the pane iframe carries no allow="bluetooth", and
     Web Bluetooth's default allowlist 'self' denies the cross-origin
     frame), and Chromium answers getAvailability() false with the
     "Permissions policy violation" console error while KEEPING the
     member - the run-30 meta[7]=2 shape. Deleting the member is the
     ScramJet-proven passing shape (del("Navigator.prototype.bluetooth"),
     meta[7]=0). No getAvailability stub: faking a resolved value would
     fake a fingerprint signal. */
  try {
    const NP = (w as { Navigator?: { prototype?: Record<string, unknown> } }).Navigator
      ?.prototype as Record<string, unknown> | undefined;
    if (NP && "bluetooth" in NP) delete NP.bluetooth;
  } catch {
    /* a sealed prototype keeps the API: fail-closed */
  }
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
  /* #726/#708: the AST eval-rewrite lane wraps direct eval call
     sites as eval(__zlRG(a), ...rest), so __zlRG must exist BEFORE
     any page script runs. Publish the fail-closed identity first:
     every input passes through unchanged (non-string input and a
     not-yet-ready renamer both fail closed, never throwing); the
     evalrw warmup below replaces it with the wasm renamer once
     ready. Non-enumerable like every shim mark; a sealed realm
     falls back to a plain assignment, and a fully sealed global
     leaves the lane failing closed. */
  if (evalRewrite === "on") {
    const stub = (a: unknown): unknown => a;
    try {
      Object.defineProperty(w, "__zlRG", {
        value: stub,
        configurable: true,
        enumerable: false,
      });
    } catch {
      try {
        w.__zlRG = stub;
      } catch {
        /* sealed realm: the lane fails closed */
      }
    }
  }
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
  /* #726 run 19 (the DeepWiki conviction): a TT-gated loader
     mints its realm-eval program with policy.createScript and
     hands eval a TrustedScript - native eval unwraps the mint on
     call, so the string lane never fired and the mint was never
     renamed on any run. Close the lane at the source: wrap
     trustedTypes.createPolicy so the returned policy's
     createScript pipes string sources through __zlRG before the
     native mint. trustedTypes stays visible (deleting the API
     would force a loader fallback we do not control); every
     wrapper is a Proxy over the native callee, so each
     stringifies as native code, and the factory shadow is a
     non-enumerable own property. Fail-closed: a missing renamer,
     a non-string input, or any wrap error keeps byte-identical
     native behavior; the parse-only fallback matches the eval
     lane's contract. Scope-safe (#708 run 23): the rename
     happens at mint time and eval stays native, so direct-eval
     scope is preserved - this seam arms page-wide. */
  /* #714 gsign-b6: the eval Proxy's TrustedScript re-mint lane needs the
     NATIVE createPolicy, captured before the TT wrap below shadows it. */
  let remintCP: ((name: string, rules: unknown) => { createScript?: (s: unknown) => unknown } | undefined) | undefined;
  try {
    const tt0 = (w as { trustedTypes?: { createPolicy?: unknown } }).trustedTypes;
    if (tt0 && typeof tt0.createPolicy === "function") {
      remintCP = tt0.createPolicy.bind(tt0) as typeof remintCP;
    }
  } catch {
    /* unreadable factory: the re-mint lane fails closed */
  }
  let remintPolicy: { createScript: (s: unknown) => unknown } | null | undefined;
  /* Policy names only need to be unique per document, and every other name
     source here is unsafe: Math.floor(...).toString(36) throws "requires that
     'this' be a Number" in this realm, which left remintPolicy null and sent
     every VM TrustedScript through unrenamed. */
  let remintSeq = 0;
  try {
    const tt = (w as { trustedTypes?: Record<string, unknown> }).trustedTypes;
    /* #714 gsign-b6: the BotGuard VM in the /_/bscframe sentinel realm
       mints its ~69KB program with policy.createScript and hands eval a
       TrustedScript (measured live: eval(TrustedScript) in the sentinel
       realm, never a string). The eval Proxy's string gate passes a
       TrustedScript through unrenamed, and the page-wide eval-shim key
       is off for this site, so the mint ran with native engine-origin
       location reads - the residual rrk=46 token delta. Arm the
       mint-time rename in the sentinel realm as well (evalProxy installs
       only in the SW-marked bscframe document, so the scope holds); the
       rename itself happens at createScript call time, when __zlAnc is
       already installed, so the sentinel pass applies via the renamer's
       own realm detection. */
    if ((pageShim || evalProxy === "on") && tt && typeof tt.createPolicy === "function") {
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
     take. The seam shadows window.Function with a Proxy over the
     native intrinsic (apply AND construct traps; property reads
     forward, so name and toString keep the native shape) and
     renames the BODY argument - the last one - through __zlRG
     with the realm's frame flag. Conservative skip: a call whose
     parameter arguments name a receiver or a location member
     (window, self, globalThis, document, top, parent, location,
     URL, documentURI, baseURI) stays native - a shadowing
     parameter binding must keep its native read. Fail-closed
     everywhere; the parse-only fallback matches the eval lane's
     contract. Residual: Function.prototype.constructor still
     names the NATIVE intrinsic, so (function(){}).constructor
     ("...") escapes the seam. Scope-safe (#708 run 23): Function
     programs run in global scope by spec, so this arms
     page-wide. */
  try {
    const natF = w.Function as ((...a: unknown[]) => unknown) | undefined;
    if (pageShim && typeof natF === "function") {
      const renameFArgs = (args: unknown[]): unknown[] => {
        const rg = w.__zlRG as ((js: string, frame?: boolean) => string) | undefined;
        if (typeof rg !== "function") return args;
        for (let i = 0; i + 1 < args.length; i++) {
          if (typeof args[i] !== "string" || RENAME_TOKENS.test(args[i] as string)) {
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
  /* #708 run 23: the eval Proxy is the ONE scope-breaking seam -
     a syntactically direct eval under it runs in global scope
     (spec-guaranteed, the pin-230 live conviction) - so it
     installs only in the document the SW marked: the /_/bscframe
     sentinel realm the attestation evals into. Every page realm
     keeps native eval. */
  /* #714: the frame-ancestor stand-in rides the sentinel mark of
     EITHER lane - the eval Proxy's (evalProxy) or the eval-rewrite
     lane's (evalSentinel, the same /_/bscframe document the SW
     marks) - because the renamer's sentinel variant needs __zlAnc
     defined; without the stand-in those renames fail closed to
     frame mode. window.top/parent are [LegacyUnforgeable], so the
     code rename is the only channel that works. */
  if (evalProxy === "on" || evalSentinel === "on") installAncestorStandIn(w, ancPath);
  if (evalProxy !== "on") return;
  const wrapped = new Proxy(nat, {
    apply(target: typeof nat, _thisArg: unknown, args: unknown[]) {
      const rg = w.__zlRG as
        | ((js: string, frame?: boolean, sentinel?: boolean) => string)
        | undefined;
      const s = args[0];
      if (typeof s !== "string") {
        /* #714 gsign-b6 (measured live): the BotGuard VM in the sentinel
           realm hands eval a TrustedScript minted in ANOTHER realm (the
           sign-in pane's unwrapped factory), so the string gate passes it
           through unrenamed and the VM reads the native engine origin -
           the residual rrk=46 token delta. Rename at eval time and
           re-mint the renamed source through a default (identity) policy
           created from the NATIVE factory in THIS realm, so eval still
           receives a TrustedScript (CSP require-trusted-types-safe).
           Fail-closed at every step: not a TrustedScript, no renamer, no
           factory, a rejected policy name (CSP trusted-types allowlist),
           or a mint failure all pass the original argument through
           untouched. */
        try {
          const tt = (w as { trustedTypes?: { isScript?: (v: unknown) => boolean } }).trustedTypes;
          if (
            tt &&
            typeof tt.isScript === "function" &&
            tt.isScript(s) &&
            typeof rg === "function" &&
            typeof remintCP === "function"
          ) {
            const src = String(s);
            const renamed = rg(src, frame, w.__zlAnc !== undefined);
            if (remintPolicy === undefined) {
              try {
                /* Chromium gives a policy created with {} NO default
                   createScript (it throws at mint time), so pass an
                   explicit identity callback. */
                const p = remintCP("__zl_rg_" + ++remintSeq, {
                  createScript: (x: unknown) => x,
                });
                remintPolicy =
                  p && typeof p.createScript === "function"
                    ? (p as { createScript: (s: unknown) => unknown })
                    : null;
              } catch {
                remintPolicy = null; /* policy name rejected: passthrough */
              }
            }
            if (remintPolicy) {
              const minted = remintPolicy.createScript(renamed);
              try {
                return Reflect.apply(target, w, [minted, ...args.slice(1)]);
              } catch (e) {
                /* same parse-only fallback contract as the string lane */
                if (e instanceof SyntaxError) return Reflect.apply(target, w, args);
                throw e;
              }
            }
          }
        } catch {}
        return Reflect.apply(target, w, args);
      }
      if (typeof rg !== "function") {
        return Reflect.apply(target, w, args);
      }
      /* Hot path: nothing to rename, so hand the native bytes straight
         through instead of paying a wasm parse. Semantically identical
         (the renamer only substitutes the identifiers above) and it is
         the difference between a snippet eval costing microseconds or
         milliseconds. */
      if (!RENAME_TOKENS.test(s)) return Reflect.apply(target, w, args);
      let renamed: string;
      try {
        /* fail-closed on the stand-in: without __zlAnc the sentinel
           renames would point at nothing, so frame mode keeps the
           bytes' top/parent reads native. */
        renamed = rg(s, frame, w.__zlAnc !== undefined);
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
