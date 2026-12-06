import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyEvalShim } from "../bootstrap/evalshim";

/* Fake realm: a native eval that records its calls, an optional
   currentScript src, and an injectable module loader. */
function makeWin(src?: string) {
  const calls: unknown[][] = [];
  const native = vi.fn((...a: unknown[]) => {
    calls.push(a);
    return "native-result";
  });
  const w: Record<string, unknown> = {
    eval: native,
    document: src === undefined ? {} : { currentScript: { src } },
  };
  return { w, calls, native };
}

describe("applyEvalShim (#726)", () => {
  it("installs nothing when the site gate is off", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    applyEvalShim(w, "native", "on", "off", vi.fn());
    expect(w.eval).toBe(native);
    expect(w.__zlEvalShim).toBeUndefined();
  });

  it("installs nothing when eval-shim is off (the run-18 default disarm)", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", undefined, "off", load);
    applyEvalShim(w, "virtual", "off", "off", load);
    expect(w.eval).toBe(native);
    expect(load).not.toHaveBeenCalled();
    expect(w.__zlEvalShim).toBeUndefined();
  });

  it("installs nothing without a currentScript src", () => {
    const { w, native } = makeWin();
    const load = vi.fn();
    applyEvalShim(w, "virtual", "on", "on", load);
    expect(w.eval).toBe(native);
    expect(load).not.toHaveBeenCalled();
  });

  it("wraps eval and loads the sibling module once, derived from the bootstrap src", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "on", "on", load);
    expect(w.eval).not.toBe(native);
    expect(load).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledWith("https://engine.host/zlsw/evalrw.js");
  });

  it("is once-per-realm", () => {
    const { w } = makeWin("https://engine.host/zlsw/bootstrap.js");
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "on", "on", load);
    applyEvalShim(w, "virtual", "on", "on", load);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("passes strings through unchanged before the renamer lands (fail-closed)", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    applyEvalShim(w, "virtual", "on", "on", vi.fn(() => Promise.resolve()));
    const out = (w.eval as (s: string) => unknown)("location.origin");
    expect(out).toBe("native-result");
    expect(native).toHaveBeenCalledWith("location.origin");
  });

  it("renames string sources through __zlRG and passes the rest of the args", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    applyEvalShim(w, "virtual", "on", "on", vi.fn(() => Promise.resolve()));
    w.__zlRG = (js: string) => js.replace("location", "__zl");
    const out = (w.eval as (...a: unknown[]) => unknown)("location.origin", "extra");
    expect(out).toBe("native-result");
    expect(native).toHaveBeenCalledWith("__zl.origin", "extra");
  });

  it("fails closed when the renamer throws", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    applyEvalShim(w, "virtual", "on", "on", vi.fn(() => Promise.resolve()));
    w.__zlRG = () => {
      throw new Error("boom");
    };
    (w.eval as (s: string) => unknown)("location.origin");
    expect(native).toHaveBeenCalledWith("location.origin");
  });

  it("returns non-string arguments unchanged", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    applyEvalShim(w, "virtual", "on", "on", vi.fn(() => Promise.resolve()));
    w.__zlRG = vi.fn();
    const obj = { code: 1 };
    const out = (w.eval as (...a: unknown[]) => unknown)(obj);
    expect(out).toBe("native-result");
    expect(w.__zlRG).not.toHaveBeenCalled();
    expect(native).toHaveBeenCalledWith(obj);
  });

  it("passes TrustedScript-wrapped programs through native, unrenamed (#726 live-source survey)", () => {
    /* Chromium's eval UNWRAPS TrustedScript arguments (verified
       in-browser against a created policy), and the live sign-in
       loader arms that path: its capability probe
       t.eval(K.createScript(V)) === 1 succeeds on Chrome, so
       the loader's realm-eval programs arrive as TrustedScript
       objects, not strings. Native eval returns a non-string
       argument unchanged, so the passthrough IS the real-browser
       outcome: the renamer never sees these programs. */
    const w: Record<string, unknown> = {
      eval: (s: unknown) => (0, eval)(s as string),
      document: { currentScript: { src: "https://engine.host/zlsw/bootstrap.js" } },
    };
    applyEvalShim(w, "virtual", "on", "on", () => Promise.resolve());
    const rg = vi.fn((js: string) => js);
    w.__zlRG = rg;
    const ts = { toString: () => "6*7" };
    Object.defineProperty(ts, Symbol.toStringTag, { value: "TrustedScript" });
    const out = (w.eval as (a: unknown) => unknown)(ts);
    expect(out).toBe(ts);
    expect(rg).not.toHaveBeenCalled();
  });

  it("forwards property reads to the native callee (name, toString stay native-shaped)", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    applyEvalShim(w, "virtual", "on", "on", vi.fn(() => Promise.resolve()));
    expect((w.eval as { name?: string }).name).toBe(native.name);
    /* Function.prototype.toString on a callable Proxy is V8's
       "function () { [native code] }", while native eval reads
       "function eval() { [native code] }": a toString probe CAN
       tell the substitution. The lane's documented structural
       ceiling (evalshim.ts honest limits), pinned here so a
       regression in the shape surfaces. */
    expect(String(w.eval)).toBe("function () { [native code] }");
  });

  it("propagates a runtime throw from the renamed program without re-running the original (#726 run 16)", () => {
    /* The run-16 degenerate-attestation class: the old catch retried
       the ORIGINAL bytes whenever the renamed program threw at
       runtime, so a side-effecting program executed twice. */
    const w: Record<string, unknown> = {
      eval: (s: unknown) => (0, eval)(s as string),
      document: { currentScript: { src: "https://engine.host/zlsw/bootstrap.js" } },
    };
    applyEvalShim(w, "virtual", "on", "on", () => Promise.resolve());
    w.__zlRG = (js: string) => js + ";throw new Error('vm-broke')";
    const g = globalThis as Record<string, unknown>;
    g.__zlRun17 = 0;
    expect(() =>
      (w.eval as (s: string) => unknown)("globalThis.__zlRun17++;"),
    ).toThrow("vm-broke");
    expect(g.__zlRun17).toBe(1);
    delete g.__zlRun17;
  });

  it("falls back to the native bytes only when the renamed source does not parse", () => {
    const w: Record<string, unknown> = {
      eval: (s: unknown) => (0, eval)(s as string),
      document: { currentScript: { src: "https://engine.host/zlsw/bootstrap.js" } },
    };
    applyEvalShim(w, "virtual", "on", "on", () => Promise.resolve());
    w.__zlRG = () => "{ this does not parse";
    const g = globalThis as Record<string, unknown>;
    const out = (w.eval as (s: string) => unknown)("globalThis.__zlRun17b = 41;");
    expect(g.__zlRun17b).toBe(41);
    expect(out).toBe(41);
    delete g.__zlRun17b;
  });

  it("passes the realm's frame flag to the renamer (#726 run 17)", () => {
    const probe = (topOf: (w: Record<string, unknown>) => unknown) => {
      const native = vi.fn();
      const w: Record<string, unknown> = {
        eval: native,
        document: { currentScript: { src: "https://engine.host/zlsw/bootstrap.js" } },
      };
      w.top = topOf(w);
      applyEvalShim(w, "virtual", "on", "on", () => Promise.resolve());
      const rg = vi.fn((js: string) => js);
      w.__zlRG = rg;
      (w.eval as (s: string) => unknown)("top.location");
      return rg.mock.calls[0];
    };
    /* a top realm (w === w.top) renames in top mode; page realms
       never carry the sentinel flag (no __zlAnc stand-in) */
    expect(probe((w) => w)).toEqual(["top.location", false, false]);
    /* a subframe realm (w !== w.top) renames in frame mode */
    expect(probe(() => ({}))).toEqual(["top.location", true, false]);
    /* an absent top read keeps top mode, the pre-run-17 rename set */
    expect(probe(() => undefined)).toEqual(["top.location", false, false]);
  });

  it("installs the shim mark non-enumerable (#726 run 17)", () => {
    const { w } = makeWin("https://engine.host/zlsw/bootstrap.js");
    applyEvalShim(w, "virtual", "on", "on", () => Promise.resolve());
    expect(w.__zlEvalShim).toBe(true);
    expect(Object.keys(w)).not.toContain("__zlEvalShim");
    expect(Object.getOwnPropertyDescriptor(w, "__zlEvalShim")?.enumerable).toBe(false);
  });
});


describe("applyEvalShim TrustedScript seam (#726 run 19)", () => {
  /* The DeepWiki conviction: Chromium exposes trustedTypes in the
     gated realm, so a TT-gated loader mints its realm-eval program
     with policy.createScript and hands eval a TrustedScript - the
     string lane never fires. The seam must rename at createScript
     time, before the native mint. */
  function makeTTWin() {
    const minted: unknown[][] = [];
    const policy = {
      getName: () => "test-policy",
      createScript: (...a: unknown[]) => {
        minted.push(a);
        return { __trusted: a[0] };
      },
    };
    /* Browser shape: createPolicy lives on the factory PROTOTYPE
       (TrustedTypePolicyFactory.prototype), so the seam's own-property
       shadow is genuinely fresh and non-enumerable - the fixture must
       mirror that or the enumerability assert is dishonest
       (defineProperty leaves an existing own property's unspecified
       attributes unchanged). */
    const htmlPolicy = { createHTML: (s: unknown) => ({ __html: s }) };
    const w: Record<string, unknown> = {
      eval: vi.fn((...a: unknown[]) => a[0]),
      document: { currentScript: { src: "https://engine.host/zlsw/bootstrap.js" } },
      trustedTypes: Object.create({
        createPolicy: vi.fn((name: string) => (name === "html" ? htmlPolicy : policy)),
      }),
    };
    return { w, minted, policy, htmlPolicy };
  }

  it("renames string sources at createScript time, before the native mint", () => {
    const { w, minted } = makeTTWin();
    applyEvalShim(w, "virtual", "on", "on", () => Promise.resolve());
    w.__zlRG = (js: string) => js.replace("location", "__zl");
    const p = (w.trustedTypes as { createPolicy: (n: string, o: unknown) => { createScript: (s: string) => unknown } }).createPolicy("test", {});
    const out = p.createScript("location.origin");
    expect(out).toEqual({ __trusted: "__zl.origin" });
    expect(minted[0][0]).toBe("__zl.origin");
  });

  it("rides the realm's frame flag to the renamer", () => {
    const { w } = makeTTWin();
    w.top = {};
    applyEvalShim(w, "virtual", "on", "on", () => Promise.resolve());
    const rg = vi.fn((js: string) => js);
    w.__zlRG = rg;
    const p = (w.trustedTypes as { createPolicy: (n: string, o: unknown) => { createScript: (s: string) => unknown } }).createPolicy("test", {});
    p.createScript("top.location");
    expect(rg.mock.calls[0]).toEqual(["top.location", true]);
  });

  it("fails closed before the renamer lands (original bytes minted)", () => {
    const { w, minted } = makeTTWin();
    applyEvalShim(w, "virtual", "on", "on", () => Promise.resolve());
    const p = (w.trustedTypes as { createPolicy: (n: string, o: unknown) => { createScript: (s: string) => unknown } }).createPolicy("test", {});
    p.createScript("location.origin");
    expect(minted[0][0]).toBe("location.origin");
  });

  it("fails closed when the renamer throws", () => {
    const { w, minted } = makeTTWin();
    applyEvalShim(w, "virtual", "on", "on", () => Promise.resolve());
    w.__zlRG = () => {
      throw new Error("boom");
    };
    const p = (w.trustedTypes as { createPolicy: (n: string, o: unknown) => { createScript: (s: string) => unknown } }).createPolicy("test", {});
    p.createScript("location.origin");
    expect(minted[0][0]).toBe("location.origin");
  });

  it("keeps non-string createScript inputs unchanged", () => {
    const { w, minted } = makeTTWin();
    applyEvalShim(w, "virtual", "on", "on", () => Promise.resolve());
    w.__zlRG = vi.fn((js: string) => js);
    const p = (w.trustedTypes as { createPolicy: (n: string, o: unknown) => { createScript: (s: unknown) => unknown } }).createPolicy("test", {});
    const obj = { code: 1 };
    p.createScript(obj);
    expect(minted[0][0]).toBe(obj);
    expect(w.__zlRG).not.toHaveBeenCalled();
  });

  it("forwards policy members other than createScript untouched", () => {
    const { w } = makeTTWin();
    applyEvalShim(w, "virtual", "on", "on", () => Promise.resolve());
    w.__zlRG = (js: string) => js;
    const p = (w.trustedTypes as { createPolicy: (n: string, o: unknown) => { getName: () => string } }).createPolicy("test", {});
    expect(p.getName()).toBe("test-policy");
  });

  it("leaves policies without createScript alone (no invented members)", () => {
    const { w } = makeTTWin();
    applyEvalShim(w, "virtual", "on", "on", () => Promise.resolve());
    w.__zlRG = (js: string) => js;
    const p = (w.trustedTypes as { createPolicy: (n: string, o: unknown) => { createScript?: unknown } }).createPolicy("html", { createHTML: null });
    expect(p.createScript).toBeUndefined();
  });

  it("keeps trustedTypes visible and the factory non-enumerably wrapped", () => {
    const { w, policy } = makeTTWin();
    const natCP = (w.trustedTypes as { createPolicy: unknown }).createPolicy;
    applyEvalShim(w, "virtual", "on", "on", () => Promise.resolve());
    const tt = w.trustedTypes as Record<string, unknown>;
    expect(tt.createPolicy).not.toBe(natCP);
    expect(Object.keys(tt)).not.toContain("createPolicy");
    expect(Object.getOwnPropertyDescriptor(tt, "createPolicy")?.enumerable).toBe(false);
  });

  it("installs nothing on the TT lane when the site gate is off", () => {
    const { w } = makeTTWin();
    const natCP = (w.trustedTypes as { createPolicy: unknown }).createPolicy;
    applyEvalShim(w, "virtual", "off", "off", () => Promise.resolve());
    expect((w.trustedTypes as { createPolicy: unknown }).createPolicy).toBe(natCP);
  });
});



describe("applyEvalShim Function seam and renamer preload (#726 run 20)", () => {
  /* The Function lane and the mint race: new Function(...) is the
     one remaining string-execution intrinsic the run-19 seam did
     not cover, and the renamer's wasm init is a three-fetch chain
     (evalrw.js -> rewriter_wasm.js -> rewriter_wasm_bg.wasm) that a
     fast loader mint can beat; the seam renames single-program
     Function calls and preloads the wasm bytes in parallel. */
  function makeFunWin() {
    const built: unknown[][] = [];
    const nativeFun = vi.fn(function zlNat(...a: unknown[]) {
      built.push(a);
      return function zlBody(..._r: unknown[]) {
        return "fn";
      };
    });
    const links: Record<string, unknown>[] = [];
    const w: Record<string, unknown> = {
      eval: vi.fn((...a: unknown[]) => a[0]),
      Function: nativeFun,
      document: {
        currentScript: { src: "https://engine.host/zlsw/bootstrap.js" },
        head: {
          appendChild: (n: Record<string, string>) => {
            links.push(n);
          },
        },
        createElement: (_t: string) => {
          const link: Record<string, unknown> = {
            setAttribute: function setAttr(
              this: Record<string, unknown>,
              k: string,
              v: string,
            ) {
              this[k] = v;
            },
          };
          return link;
        },
      },
    };
    return { w, built, nativeFun, links };
  }

  it("wraps window.Function when armed and never when the gate is off", () => {
    const a = makeFunWin();
    applyEvalShim(a.w, "virtual", "on", "on", () => Promise.resolve());
    expect(a.w.Function).not.toBe(a.nativeFun);
    const b = makeFunWin();
    applyEvalShim(b.w, "virtual", "off", "off", () => Promise.resolve());
    expect(b.w.Function).toBe(b.nativeFun);
  });

  it("renames the single-program body through __zlRG on both the call and construct forms", () => {
    const { w, built } = makeFunWin();
    applyEvalShim(w, "virtual", "on", "on", () => Promise.resolve());
    w.__zlRG = (js: string) => js.replace("location", "__zl");
    const F = w.Function as (...a: unknown[]) => unknown;
    F("location.origin");
    new (F as unknown as new (...a: unknown[]) => unknown)("location.origin");
    expect(built[0][0]).toBe("__zl.origin");
    expect(built[1][0]).toBe("__zl.origin");
  });

  it("rides the realm's frame flag to the renamer", () => {
    const { w } = makeFunWin();
    w.top = {};
    applyEvalShim(w, "virtual", "on", "on", () => Promise.resolve());
    const rg = vi.fn((js: string) => js);
    w.__zlRG = rg;
    const F = w.Function as (...a: unknown[]) => unknown;
    F("location.origin");
    expect(rg.mock.calls[0]).toEqual(["location.origin", true]);
  });

  it("fails closed before the renamer lands and when the renamer throws", () => {
    const a = makeFunWin();
    applyEvalShim(a.w, "virtual", "on", "on", () => Promise.resolve());
    (a.w.Function as (...a: unknown[]) => unknown)("location.origin");
    expect(a.built[0][0]).toBe("location.origin");
    const b = makeFunWin();
    applyEvalShim(b.w, "virtual", "on", "off", () => Promise.resolve());
    b.w.__zlRG = () => {
      throw new Error("boom");
    };
    (b.w.Function as (...a: unknown[]) => unknown)("location.origin");
    expect(b.built[0][0]).toBe("location.origin");
  });

  it("keeps non-string and parameter-shadowed calls native (conservative skip)", () => {
    const { w, built } = makeFunWin();
    applyEvalShim(w, "virtual", "on", "on", () => Promise.resolve());
    w.__zlRG = vi.fn((js: string) => js.replace("location", "__zl"));
    const F = w.Function as (...a: unknown[]) => unknown;
    const obj = { code: 1 };
    F(obj);
    F("location", "return 1");
    expect(built[0][0]).toBe(obj);
    expect(built[1]).toEqual(["location", "return 1"]);
    expect(w.__zlRG).not.toHaveBeenCalled();
  });

  it("renames the body argument when the parameter arguments are clean", () => {
    const { w, built } = makeFunWin();
    applyEvalShim(w, "virtual", "on", "on", () => Promise.resolve());
    w.__zlRG = (js: string) => js.replace("location", "__zl");
    const F = w.Function as (...a: unknown[]) => unknown;
    F("a", "b", "return location.href");
    expect(built[0]).toEqual(["a", "b", "return __zl.href"]);
  });

  it("preserves the realm's own descriptor shape on the Function shadow", () => {
    const { w } = makeFunWin();
    Object.defineProperty(w, "Function", {
      value: w.Function,
      writable: true,
      enumerable: true,
      configurable: true,
    });
    const nat = w.Function;
    applyEvalShim(w, "virtual", "on", "on", () => Promise.resolve());
    expect(w.Function).not.toBe(nat);
    const d = Object.getOwnPropertyDescriptor(w, "Function");
    expect(d?.writable).toBe(true);
    expect(d?.enumerable).toBe(true);
    expect(d?.configurable).toBe(true);
  });

  it("preloads the sibling wasm in parallel with the module chain", () => {
    const { w, links } = makeFunWin();
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "on", "on", load);
    expect(links.length).toBe(1);
    expect(links[0].rel).toBe("preload");
    expect(links[0].as).toBe("fetch");
    expect(links[0].crossorigin).toBe("anonymous");
    expect(links[0].href).toBe("https://engine.host/zlsw/rewriter_wasm_bg.wasm");
    expect(load).toHaveBeenCalledWith("https://engine.host/zlsw/evalrw.js");
  });

  it("injects no preload without a DOM head but still loads the module (fail-closed)", () => {
    const { w } = makeFunWin();
    (w.document as { head?: unknown }).head = undefined;
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "on", "on", load);
    expect(load).toHaveBeenCalledTimes(1);
  });
});

describe("applyEvalShim scoped arming (#708 run 23)", () => {
  it("keeps native eval in the page realm while the renamer warms", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "on", "off", load);
    expect(w.eval).toBe(native);
    expect(w.__zlEvalShim).toBeUndefined();
    expect(load).toHaveBeenCalledWith("https://engine.host/zlsw/evalrw.js");
  });

  it("shadows Function in the page realm without wrapping eval", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    const natF = function nop() {};
    w.Function = natF;
    applyEvalShim(w, "virtual", "on", "off", vi.fn(() => Promise.resolve()));
    expect(w.eval).toBe(native);
    expect(w.Function).not.toBe(natF);
  });

  it("installs nothing when the doc scope is on but the site key is off", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "off", "on", load);
    expect(w.eval).toBe(native);
    expect(load).not.toHaveBeenCalled();
  });
});

describe("applyEvalShim per-seam split (#708 run 28)", () => {
  it("renamer key alone arms the warmup but keeps eval, Function and TrustedScript native", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    const natF = function nop() {};
    w.Function = natF;
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "off", "off", load, "on");
    expect(load).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledWith("https://engine.host/zlsw/evalrw.js");
    expect(w.eval).toBe(native);
    expect(w.Function).toBe(natF);
    expect(w.__zlEvalShim).toBeUndefined();
  });

  it("sentinel mark + renamer key (site key off) wraps eval - the bscframe-only arm", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "off", "on", load, "on");
    expect(w.eval).not.toBe(native);
    expect(w.__zlEvalShim).toBe(true);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("sentinel mark without the renamer key and site key off installs nothing", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "off", "on", load, "off");
    expect(w.eval).toBe(native);
    expect(load).not.toHaveBeenCalled();
    expect(w.__zlEvalShim).toBeUndefined();
  });

  it("legacy site key still arms every seam (back-compat)", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    const natF = function nop() {};
    w.Function = natF;
    applyEvalShim(w, "virtual", "on", "off", vi.fn(() => Promise.resolve()));
    expect(w.Function).not.toBe(natF);
    expect(w.eval).toBe(native); /* proxy needs the sentinel mark */
  });
});


/* #714: the frame-ancestor stand-in in the bscframe sentinel realm.
   Live evidence: window.top/parent are [LegacyUnforgeable] own
   accessors in Chromium (defineProperty on them THROWS - the
   window-surface approach is dead there), so the stand-in is a plain
   __zlAnc property and the sentinel-mode renamer (the wasm
   rewriteGlobalsSentinel pass) points the VM's bare top/parent reads
   at it. The run-30 probe measured the throw inside the adopted
   realm while ScramJet's accepted single-origin realm never throws. */
function makeBscWin() {
  const calls: unknown[][] = [];
  const native = vi.fn((...a: unknown[]) => {
    calls.push(a);
    return "native-result";
  });
  const parentLoc = {
    href: "https://engine.host/",
    origin: "https://engine.host",
    protocol: "https:",
    host: "engine.host",
    hostname: "engine.host",
    port: "",
    pathname: "/",
    search: "",
    hash: "",
    assign: vi.fn(),
    replace: vi.fn(),
    reload: vi.fn(),
  };
  const natParent: Record<string, unknown> = {
    location: parentLoc,
    postMessage: vi.fn(),
  };
  const w: Record<string, unknown> = {
    eval: native,
    document: { currentScript: { src: "https://engine.host/zlsw/bootstrap.js" } },
    location: { href: "https://engine.host/_/bscframe" },
    parent: natParent,
  };
  return { w, natParent, parentLoc, native, calls };
}

describe("applyEvalShim ancestor stand-in (#714, sentinel mode)", () => {
  it("defines __zlAnc only in the marked sentinel realm", () => {
    const { w } = makeBscWin();
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "off", "on", load, "on");
    const anc = w.__zlAnc as Record<string, unknown> | undefined;
    expect(anc).toBeDefined();
    expect(anc).not.toBe(w);
    expect(anc?.top).toBe(anc);
    expect(anc?.parent).toBe(anc);
  });

  it("keeps the frame-detection identity a real browser answers", () => {
    const { w } = makeBscWin();
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "off", "on", load, "on");
    const anc = w.__zlAnc as Record<string, unknown>;
    /* the run-16 frame lie must not return: the stand-in's location
       is a separate object from the realm's own location view, and
       the stand-in is a separate object from the realm's window */
    expect(anc.location).not.toBe(w.location);
    expect(anc.location).not.toBe(w.__zl);
    expect(anc).not.toBe(w);
    /* top === parent (one shared stand-in, like a direct-child frame) */
    expect(anc.top).toBe(anc.parent);
  });

  it("answers the stand-in location with the virtual origin once __zlVO lands", () => {
    const { w, parentLoc } = makeBscWin();
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "off", "on", load, "on");
    w.__zlVO = "https://accounts.google.com";
    parentLoc.pathname = "/v3/signin/identifier";
    parentLoc.search = "?continue=x";
    const loc = (w.__zlAnc as Record<string, unknown>).location as Record<string, unknown>;
    expect(loc.href).toBe("https://accounts.google.com/v3/signin/identifier?continue=x");
    expect(loc.origin).toBe("https://accounts.google.com");
    expect(loc.protocol).toBe("https:");
    expect(loc.host).toBe("accounts.google.com");
    expect(loc.hostname).toBe("accounts.google.com");
    expect(loc.port).toBe("");
    expect(loc.pathname).toBe("/v3/signin/identifier");
    expect(loc.search).toBe("?continue=x");
  });

  it("answers the native parent values before __zlVO lands (never a fabricated origin)", () => {
    const { w, parentLoc } = makeBscWin();
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "off", "on", load, "on");
    const loc = (w.__zlAnc as Record<string, unknown>).location as Record<string, unknown>;
    expect(loc.href).toBe(parentLoc.href);
    expect(loc.origin).toBe("https://engine.host");
  });

  it("never defines top/parent (the [LegacyUnforgeable] surface stays untouched)", () => {
    const { w } = makeBscWin();
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "off", "on", load, "on");
    expect(Object.getOwnPropertyDescriptor(w, "__zlAnc")?.configurable).toBe(true);
    expect(Object.getOwnPropertyDescriptor(w, "__zlAnc")?.enumerable).toBe(false);
  });

  it("installs nothing outside the sentinel mark (page realm has no __zlAnc)", () => {
    const { w } = makeBscWin();
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "on", "off", load, "on"); /* doc scope off */
    w.__zlVO = "https://accounts.google.com";
    expect(w.__zlAnc).toBeUndefined();
  });

  it("installs nothing when the origin gate is off", () => {
    const { w } = makeBscWin();
    applyEvalShim(w, "native", "off", "on", vi.fn(() => Promise.resolve()), "on");
    expect(w.__zlAnc).toBeUndefined();
  });

  it("installs nothing when the parent location is unreadable (fail-closed)", () => {
    const { w } = makeBscWin();
    (w.parent as Record<string, unknown>).location = undefined;
    applyEvalShim(w, "virtual", "off", "on", vi.fn(() => Promise.resolve()), "on");
    expect(w.__zlAnc).toBeUndefined();
  });

  it("forwards navigation and postMessage to the native parent", () => {
    const { w, natParent, parentLoc } = makeBscWin();
    applyEvalShim(w, "virtual", "off", "on", vi.fn(() => Promise.resolve()), "on");
    const anc = w.__zlAnc as Record<string, unknown>;
    (anc.location as { assign(u: string): void }).assign("/next");
    expect(parentLoc.assign).toHaveBeenCalledWith("/next");
    (anc as { postMessage(...a: unknown[]): void }).postMessage("m", "https://accounts.google.com");
    expect(natParent.postMessage).toHaveBeenCalledWith("m", "https://accounts.google.com");
  });

  it("passes the sentinel flag to the renamer only when the stand-in exists", () => {
    const { w, native, calls } = makeBscWin();
    const seen: Array<boolean | undefined> = [];
    applyEvalShim(w, "virtual", "off", "on", vi.fn(() => Promise.resolve()), "on");
    w.__zlRG = (js: string, frame?: boolean, sentinel?: boolean) => {
      seen.push(sentinel);
      return sentinel ? js.replace(/\btop\b/g, "__zlAnc") : js;
    };
    (w.eval as (s: string) => unknown)("top.location.hostname");
    expect(seen).toEqual([true]);
    expect(native).toHaveBeenCalledWith("__zlAnc.location.hostname");
    /* fail-closed: no stand-in, no sentinel renames (frame mode) */
    delete w.__zlAnc;
    (w.eval as (s: string) => unknown)("top.location.hostname");
    expect(native).toHaveBeenLastCalledWith("top.location.hostname");
    expect(calls.length).toBe(2);
  });

  it("is idempotent across repeated applies (the once-gate covers the stand-in)", () => {
    const { w } = makeBscWin();
    applyEvalShim(w, "virtual", "off", "on", vi.fn(() => Promise.resolve()), "on");
    const first = w.__zlAnc;
    applyEvalShim(w, "virtual", "off", "on", vi.fn(() => Promise.resolve()), "on");
    expect(w.__zlAnc).toBe(first);
  });

  /* #714 gsign-b7: a /j/ clean route's NATIVE parent path is the opaque
     engine token; the real destination path lives in the parent
     realm's own virtual view (__zl). The stand-in must report the
     virtual path, never the /j/ route, on every path member. */
  it("reports the parent virtual view path when __zl is present (no /j/ route leak)", () => {
    const { w, natParent, parentLoc } = makeBscWin();
    parentLoc.pathname = "/j/AbCdEf_route_token";
    parentLoc.search = "";
    natParent.__zl = {
      href: "https://accounts.google.com/v3/signin/identifier?continue=x",
      pathname: "/v3/signin/identifier",
      search: "?continue=x",
      hash: "",
    };
    applyEvalShim(w, "virtual", "off", "on", vi.fn(() => Promise.resolve()), "on");
    w.__zlVO = "https://accounts.google.com";
    const loc = (w.__zlAnc as Record<string, unknown>).location as Record<string, unknown>;
    expect(loc.pathname).toBe("/v3/signin/identifier");
    expect(loc.search).toBe("?continue=x");
    expect(loc.href).toBe("https://accounts.google.com/v3/signin/identifier?continue=x");
    expect(loc.origin).toBe("https://accounts.google.com");
  });

  it("reads the parent __zl lazily at get-time (late parent view install still wins)", () => {
    const { w, natParent, parentLoc } = makeBscWin();
    parentLoc.pathname = "/j/route_token";
    applyEvalShim(w, "virtual", "off", "on", vi.fn(() => Promise.resolve()), "on");
    w.__zlVO = "https://accounts.google.com";
    const loc = (w.__zlAnc as Record<string, unknown>).location as Record<string, unknown>;
    /* no __zl yet: native parent path (fail-closed, pre-view) */
    expect(loc.pathname).toBe("/j/route_token");
    /* parent view lands afterwards: get-time read picks it up */
    natParent.__zl = { href: "https://accounts.google.com/v3/signin/identifier", pathname: "/v3/signin/identifier", search: "", hash: "" };
    expect(loc.pathname).toBe("/v3/signin/identifier");
    expect(loc.href).toBe("https://accounts.google.com/v3/signin/identifier");
  });

  it("falls back to native parent members when __zl is unreadable or shapeless", () => {
    const { w, natParent, parentLoc } = makeBscWin();
    parentLoc.pathname = "/j/route_token";
    parentLoc.search = "?native=1";
    natParent.__zl = { pathname: 42 }; /* no string href: not a view */
    applyEvalShim(w, "virtual", "off", "on", vi.fn(() => Promise.resolve()), "on");
    w.__zlVO = "https://accounts.google.com";
    const loc = (w.__zlAnc as Record<string, unknown>).location as Record<string, unknown>;
    expect(loc.pathname).toBe("/j/route_token");
    expect(loc.search).toBe("?native=1");
    expect(loc.href).toBe("https://accounts.google.com/j/route_token?native=1");
  });

  /* #714 gsign-b8: the parent's __zl view is NOT readable cross-frame
     from the bscframe realm, so the SW delivers the parent's virtual
     path+query through the init splice (ZL.ancPath -> the ancPath
     argument). The stand-in must report THAT path on every path member
     and in href, winning over both the unreadable parent __zl and the
     native /j/ route token; fail-closed to native when absent. */
  it("reports the SW-delivered parent virtual path (ancPath) over the native /j/ route (#714 b8)", () => {
    const { w, parentLoc } = makeBscWin();
    parentLoc.pathname = "/j/AbCdEf_route_token";
    parentLoc.search = "";
    applyEvalShim(w, "virtual", "off", "on", vi.fn(() => Promise.resolve()), "on", undefined, undefined, "/v3/signin/identifier?continue=x&hl=en");
    w.__zlVO = "https://accounts.google.com";
    const loc = (w.__zlAnc as Record<string, unknown>).location as Record<string, unknown>;
    expect(loc.pathname).toBe("/v3/signin/identifier");
    expect(loc.search).toBe("?continue=x&hl=en");
    expect(loc.hash).toBe("");
    expect(loc.href).toBe("https://accounts.google.com/v3/signin/identifier?continue=x&hl=en");
    expect(loc.origin).toBe("https://accounts.google.com");
    expect(loc.host).toBe("accounts.google.com");
  });

  it("prefers the SW-delivered ancPath over a readable parent __zl (#714 b8)", () => {
    const { w, natParent, parentLoc } = makeBscWin();
    parentLoc.pathname = "/j/route_token";
    natParent.__zl = { href: "https://accounts.google.com/stale", pathname: "/stale", search: "", hash: "" };
    applyEvalShim(w, "virtual", "off", "on", vi.fn(() => Promise.resolve()), "on", undefined, undefined, "/v3/signin/challenge/pwd");
    w.__zlVO = "https://accounts.google.com";
    const loc = (w.__zlAnc as Record<string, unknown>).location as Record<string, unknown>;
    expect(loc.pathname).toBe("/v3/signin/challenge/pwd");
    expect(loc.href).toBe("https://accounts.google.com/v3/signin/challenge/pwd");
  });

  it("fails closed to the native parent path when ancPath is absent or invalid (#714 b8)", () => {
    const { w, parentLoc } = makeBscWin();
    parentLoc.pathname = "/j/route_token";
    parentLoc.search = "?t=1";
    /* absent ancPath: the b7 fail-closed behavior */
    applyEvalShim(w, "virtual", "off", "on", vi.fn(() => Promise.resolve()), "on");
    w.__zlVO = "https://accounts.google.com";
    let loc = (w.__zlAnc as Record<string, unknown>).location as Record<string, unknown>;
    expect(loc.pathname).toBe("/j/route_token");
    expect(loc.href).toBe("https://accounts.google.com/j/route_token?t=1");
    /* invalid ancPath (not a hostless path): dropped, native fallback */
    const { w: w3, parentLoc: pl3 } = makeBscWin();
    pl3.pathname = "/j/tok2";
    applyEvalShim(w3, "virtual", "off", "on", vi.fn(() => Promise.resolve()), "on", undefined, undefined, "https://evil.example/x");
    w3.__zlVO = "https://accounts.google.com";
    loc = (w3.__zlAnc as Record<string, unknown>).location as Record<string, unknown>;
    expect(loc.pathname).toBe("/j/tok2");
  });

  it("ignores ancPath outside the sentinel mark (page realm gets no __zlAnc) (#714 b8)", () => {
    const { w } = makeBscWin();
    applyEvalShim(w, "virtual", "on", "off", vi.fn(() => Promise.resolve()), "on", undefined, undefined, "/v3/signin/identifier");
    expect(w.__zlAnc).toBeUndefined();
  });
});

describe("applyEvalShim bluetooth lane (#714)", () => {
  function makeNavRealm() {
    const realm = makeWin("https://engine.host/zlsw/bootstrap.js");
    const w = realm.w;
    class FakeNavigator {
      get bluetooth() {
        return { getAvailability: () => Promise.resolve(true) };
      }
    }
    w.Navigator = FakeNavigator;
    w.navigator = Object.create(FakeNavigator.prototype);
    return {
      w,
      Navigator: FakeNavigator as unknown as {
        prototype: { bluetooth?: { getAvailability: () => Promise<boolean> } };
      },
      navigator: w.navigator as Record<string, unknown>,
    };
  }

  it("deletes navigator.bluetooth in the armed gated realm (ScramJet del parity: meta[7]=0 shape)", () => {
    const { w, navigator } = makeNavRealm();
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "off", "on", load, "on");
    expect(Object.getOwnPropertyDescriptor((w.Navigator as { prototype: object }).prototype, "bluetooth")).toBeUndefined();
    expect("bluetooth" in navigator).toBe(false);
    expect(navigator.bluetooth).toBeUndefined();
    expect(typeof navigator.bluetooth).toBe("undefined");
  });

  it("keeps the API in a realm that never armed (ungated sites byte-identical)", () => {
    const { w, Navigator } = makeNavRealm();
    applyEvalShim(w, "virtual", "off", "off", vi.fn(() => Promise.resolve()), "off");
    expect("bluetooth" in (w.navigator as object)).toBe(true);
    expect(typeof Navigator.prototype.bluetooth?.getAvailability).toBe("function");
  });

  it("does not stub getAvailability - no invented fingerprint signal", () => {
    const { w, Navigator } = makeNavRealm();
    applyEvalShim(w, "virtual", "off", "on", vi.fn(() => Promise.resolve()), "on");
    expect(Navigator.prototype.bluetooth).toBeUndefined();
  });
});


describe("applyEvalShim eval-rewrite lane (#726/#708)", () => {
  it("publishes the fail-closed __zlRG stub synchronously when armed", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "off", "off", load, "off", "on");
    /* the stub exists BEFORE the warmup resolves: the AST-wrapped
       call sites never see a missing binding. */
    const rg = w.__zlRG as (a: unknown) => unknown;
    expect(typeof rg).toBe("function");
    /* identity: every input passes through unchanged */
    const obj = { program: "location.origin" };
    expect(rg(obj)).toBe(obj);
    expect(rg("location.origin")).toBe("location.origin");
    /* the eval binding stays native: the lane never wraps it */
    expect(w.eval).toBe(native);
    expect(load).toHaveBeenCalledWith("https://engine.host/zlsw/evalrw.js");
  });

  it("publishes the stub non-enumerably", () => {
    const { w } = makeWin("https://engine.host/zlsw/bootstrap.js");
    applyEvalShim(w, "virtual", "off", "off", vi.fn(() => Promise.resolve()), "off", "on");
    expect(Object.keys(w)).not.toContain("__zlRG");
  });

  it("publishes nothing when the key is off", () => {
    const { w } = makeWin("https://engine.host/zlsw/bootstrap.js");
    applyEvalShim(w, "virtual", "off", "off", vi.fn(() => Promise.resolve()), "on");
    expect(w.__zlRG).toBeUndefined();
  });

  it("installs the __zlAnc stand-in on the sentinel mark without the Proxy", () => {
    /* the stand-in needs a readable native parent (fail-closed),
       so the bscframe-shaped realm, not the bare makeWin one. */
    const { w, native } = makeBscWin();
    applyEvalShim(w, "virtual", "off", "off", vi.fn(() => Promise.resolve()), "off", "on", "on");
    expect(w.__zlAnc).toBeDefined();
    /* the scope-breaking Proxy stays disarmed */
    expect(w.eval).toBe(native);
  });
});

/* #726 (issue #726): the acceptance trio for the armed eval Proxy in
   the gated /_/bscframe sentinel realm, run against a REAL eval (the
   Proxy's Reflect.apply is an indirect eval, so the renamed program
   reads the test realm's global scope): an eval'd string with a bare
   location read reports the virtual origin (accounts.google.com),
   the proxy key "off" keeps native behavior, and a non-gated realm
   (location-origin "native") is untouched. */
describe("sentinel-realm runtime eval virtualization (#726 armed Proxy)", () => {
  /* reading the intrinsic off the global and calling it through the
     alias is an indirect eval (global scope), no comma operator */
  const indirect = globalThis.eval as (s: string) => unknown;
  let savedZl: unknown;
  beforeEach(() => {
    savedZl = (globalThis as Record<string, unknown>).__zl;
    (globalThis as Record<string, unknown>).__zl = {
      href: "https://accounts.google.com/",
      origin: "https://accounts.google.com",
    };
    vi.stubGlobal("location", { origin: "https://engine.example" });
  });
  afterEach(() => {
    if (savedZl === undefined) delete (globalThis as Record<string, unknown>).__zl;
    else (globalThis as Record<string, unknown>).__zl = savedZl;
    vi.unstubAllGlobals();
  });
  /* A realm whose native eval really executes and records the bytes
     it received, so the rename is asserted on the wire, not just the
     result. */
  function makeRealWin() {
    const seen: string[] = [];
    const rec = (s: string) => {
      seen.push(s);
      return indirect(s);
    };
    const w: Record<string, unknown> = {
      eval: rec,
      document: { currentScript: { src: "https://engine.host/zlsw/bootstrap.js" } },
    };
    return { w, seen, rec };
  }
  const renamer = (js: string): string => js.replace(/\blocation\b/g, "__zl");

  it("eval of a bare-location string in the gated sentinel realm reports accounts.google.com", () => {
    const { w, seen, rec } = makeRealWin();
    applyEvalShim(w, "virtual", "off", "on", vi.fn(() => Promise.resolve()), "on");
    expect(w.eval).not.toBe(rec); /* the Proxy is installed */
    w.__zlRG = renamer;
    const out = (w.eval as (s: string) => unknown)("location.origin");
    expect(seen).toEqual(["__zl.origin"]); /* renamed before native eval */
    expect(out).toBe("https://accounts.google.com");
  });

  it("proxy key off keeps native behavior in the same realm shape", () => {
    const { w, seen, rec } = makeRealWin();
    applyEvalShim(w, "virtual", "off", "off", vi.fn(() => Promise.resolve()), "on");
    expect(w.eval).toBe(rec); /* never wrapped */
    w.__zlRG = renamer;
    const out = (w.eval as (s: string) => unknown)("location.origin");
    expect(seen).toEqual(["location.origin"]); /* bytes untouched */
    expect(out).toBe("https://engine.example");
  });

  it("a non-gated realm (location-origin native) is unaffected even with the key on", () => {
    const { w, seen, rec } = makeRealWin();
    applyEvalShim(w, "native", "off", "on", vi.fn(() => Promise.resolve()), "on");
    expect(w.eval).toBe(rec);
    w.__zlRG = renamer;
    const out = (w.eval as (s: string) => unknown)("location.origin");
    expect(seen).toEqual(["location.origin"]);
    expect(out).toBe("https://engine.example");
  });
});

/* The eval-rewrite lane publishes a read-only configurable __zlRG stub;
   tests replace it the way the evalrw warmup does in a live realm. */
function setRG(w: Record<string, unknown>, rg: (js: string) => string): void {
  Object.defineProperty(w, "__zlRG", { value: rg, configurable: true });
}

describe("#714 gsign-b6: sentinel-realm TrustedScript lanes", () => {
  /* Live-measured residual: the BotGuard VM in /_/bscframe mints its
     ~69KB program with policy.createScript in ANOTHER realm (the
     sign-in pane's unwrapped factory) and hands eval a TrustedScript,
     so the eval Proxy's string gate passed it through unrenamed and the
     VM read the native engine origin. Two scoped fixes: the mint-time
     rename also arms in the sentinel realm (evalProxy on), and the eval
     Proxy renames a TrustedScript arg at eval time, re-minting the
     renamed source through a native identity policy so eval still
     receives a TrustedScript (CSP-safe). */
  function makeTTWin() {
    const minted: unknown[][] = [];
    const policy = {
      getName: () => "test-policy",
      createScript: (...a: unknown[]) => {
        minted.push(a);
        return { __trusted: a[0] };
      },
    };
    const htmlPolicy = { createHTML: (s: unknown) => ({ __html: s }) };
    const w: Record<string, unknown> = {
      eval: vi.fn((...a: unknown[]) => a[0]),
      document: { currentScript: { src: "https://engine.host/zlsw/bootstrap.js" } },
      trustedTypes: Object.create({
        createPolicy: vi.fn((name: string) => (name === "html" ? htmlPolicy : policy)),
      }),
    };
    return { w, minted, policy, htmlPolicy };
  }
  /* the sentinel-realm flag combination: page-wide eval-shim off, eval
     Proxy armed (SW-marked /_/bscframe document only), renamer lanes on */
  const sentinel = (w: Record<string, unknown>) =>
    applyEvalShim(w, "virtual", "off", "on", () => Promise.resolve(), "on", "on", "on");

  it("arms the mint-time rename in the bscframe sentinel realm (evalProxy on, page shim off)", () => {
    const { w, minted } = makeTTWin();
    sentinel(w);
    setRG(w, (js: string) => js.replace("location", "__zl"));
    const p = (w.trustedTypes as { createPolicy: (n: string, o: unknown) => { createScript: (s: string) => unknown } }).createPolicy("test", {});
    const out = p.createScript("location.origin");
    expect(out).toEqual({ __trusted: "__zl.origin" });
    expect(minted[0][0]).toBe("__zl.origin");
  });

  it("sentinel-realm TT lane fails closed before the renamer lands", () => {
    const { w, minted } = makeTTWin();
    sentinel(w);
    const p = (w.trustedTypes as { createPolicy: (n: string, o: unknown) => { createScript: (s: string) => unknown } }).createPolicy("test", {});
    p.createScript("location.origin");
    expect(minted[0][0]).toBe("location.origin");
  });

  it("sentinel-realm TT lane stays off when the eval Proxy is off", () => {
    const { w } = makeTTWin();
    const natCP = (w.trustedTypes as { createPolicy: unknown }).createPolicy;
    applyEvalShim(w, "virtual", "off", "off", () => Promise.resolve(), "on", "on", "on");
    expect((w.trustedTypes as { createPolicy: unknown }).createPolicy).toBe(natCP);
  });

  function makeTSWin(opts?: { rejectPolicy?: boolean }) {
    const calls: unknown[][] = [];
    const native = vi.fn((...a: unknown[]) => {
      calls.push(a);
      return "native-result";
    });
    const policies: string[] = [];
    const trustedTypes = {
      isScript: (v: unknown) =>
        typeof v === "object" && v !== null && (v as { __ts?: boolean }).__ts === true,
      createPolicy: (name: string, _rules: unknown) => {
        if (opts?.rejectPolicy) throw new TypeError("policy name rejected by CSP");
        policies.push(name);
        return { createScript: (s: unknown) => ({ __ts: true, src: s }) };
      },
    };
    const w: Record<string, unknown> = {
      eval: native,
      document: { currentScript: { src: "https://engine.host/zlsw/bootstrap.js" } },
      trustedTypes,
    };
    return { w, calls, native, policies };
  }
  const ts = (src: string) => ({ __ts: true, src, toString() { return this.src; } });

  it("eval of a TrustedScript in the sentinel realm re-mints the renamed source", () => {
    const { w, calls, policies } = makeTSWin();
    sentinel(w);
    setRG(w, (js: string) => js.replace(/\blocation\b/g, "__zl"));
    const out = (w.eval as (...a: unknown[]) => unknown)(ts("location.origin"));
    expect(out).toBe("native-result");
    expect(policies.length).toBe(1); /* one cached identity policy */
    const got = calls[0][0] as { __ts?: boolean; src?: string };
    expect(got.__ts).toBe(true); /* eval still receives a TrustedScript */
    expect(got.src).toBe("__zl.origin"); /* carrying the RENAMED source */
  });

  it("reuses the cached identity policy across evals", () => {
    const { w, calls, policies } = makeTSWin();
    sentinel(w);
    setRG(w, (js: string) => js.replace(/\blocation\b/g, "__zl"));
    (w.eval as (...a: unknown[]) => unknown)(ts("location.origin"));
    (w.eval as (...a: unknown[]) => unknown)(ts("location.href"));
    expect(policies.length).toBe(1);
    expect((calls[1][0] as { src?: string }).src).toBe("__zl.href");
  });

  it("passes content through unchanged before the wasm renamer lands (identity stub)", () => {
    const { w, calls } = makeTSWin();
    sentinel(w);
    (w.eval as (...a: unknown[]) => unknown)(ts("location.origin"));
    const got = calls[0][0] as { __ts?: boolean; src?: string };
    expect(got.__ts).toBe(true);
    expect(got.src).toBe("location.origin");
  });

  it("fails closed when the CSP rejects the re-mint policy name", () => {
    const { w, calls } = makeTSWin({ rejectPolicy: true });
    sentinel(w);
    setRG(w, (js: string) => js.replace(/\blocation\b/g, "__zl"));
    const arg = ts("location.origin");
    (w.eval as (...a: unknown[]) => unknown)(arg);
    expect(calls[0][0]).toBe(arg); /* original bytes, unchanged */
  });

  it("passes non-TrustedScript non-string args through untouched", () => {
    const { w, calls } = makeTSWin();
    sentinel(w);
    setRG(w, (js: string) => js);
    const arg = { plain: 1 };
    (w.eval as (...a: unknown[]) => unknown)(arg);
    expect(calls[0][0]).toBe(arg);
  });

  it("keeps the parse-only fallback for a renamed mint that fails to parse", () => {
    const { w, calls, native } = makeTSWin();
    sentinel(w);
    setRG(w, () => "((("); /* renamer output that cannot parse */
    native.mockImplementation((...a: unknown[]) => {
      if (a[0] && typeof a[0] === "object" && (a[0] as { src?: string }).src === "(((") {
        throw new SyntaxError("bad parse");
      }
      calls.push(a);
      return "native-result";
    });
    const arg = ts("location.origin");
    (w.eval as (...a: unknown[]) => unknown)(arg);
    /* the minted garbage threw SyntaxError once; the proxy then re-ran
       the ORIGINAL TrustedScript (parse-only rule, never a runtime rerun) */
    expect(calls.length).toBe(1);
    expect(calls[0][0]).toBe(arg);
  });
});
