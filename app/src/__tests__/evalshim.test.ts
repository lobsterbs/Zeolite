import { describe, expect, it, vi } from "vitest";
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
    /* a top realm (w === w.top) renames in top mode */
    expect(probe((w) => w)).toEqual(["top.location", false]);
    /* a subframe realm (w !== w.top) renames in frame mode */
    expect(probe(() => ({}))).toEqual(["top.location", true]);
    /* an absent top read keeps top mode, the pre-run-17 rename set */
    expect(probe(() => undefined)).toEqual(["top.location", false]);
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


/* #714: the frame-ancestor topology view in the bscframe sentinel
   realm. The live run-30 probe (pin 240) measured top.location
   THROWING SecurityError inside the adopted realm (shell origin
   cross-origin to the pane) while ScramJet's accepted single-origin
   realm never throws; the run-17 frame flag keeps top/parent
   receivers native on purpose, so the answer lives at the window
   surface. */
function makeBscWin() {
  const calls: unknown[][] = [];
  const native = vi.fn((...a: unknown[]) => {
    calls.push(a);
    return "native-result";
  });
  const parentLoc = {
    href: "https://engine.host/",
    origin: "https://engine.host",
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
  /* The real split-origin shape: reading top is fine, but top is a
     cross-origin WindowProxy whose members are not this realm's. */
  const natTop = { "cross-origin": true };
  const w: Record<string, unknown> = {
    eval: native,
    document: { currentScript: { src: "https://engine.host/zlsw/bootstrap.js" } },
    location: { href: "https://engine.host/_/bscframe" },
    parent: natParent,
  };
  Object.defineProperty(w, "top", { get: () => natTop, configurable: true });
  return { w, natParent, natTop, parentLoc, native, calls };
}

describe("applyEvalShim frame-ancestor view (#714)", () => {
  it("installs the shared ancestor stand-in only in the marked sentinel realm", () => {
    const { w, natTop } = makeBscWin();
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "off", "on", load, "on");
    w.__zlVO = "https://accounts.google.com";
    const t = w.top as Record<string, unknown>;
    expect(t).not.toBe(natTop);
    expect(t).toBe(w.parent); /* top === parent, like a direct-child frame */
    expect(t).not.toBe(w); /* no self lie */
  });

  it("answers top.location with the virtual origin over the native parent path", () => {
    const { w, parentLoc } = makeBscWin();
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "off", "on", load, "on");
    w.__zlVO = "https://accounts.google.com";
    parentLoc.pathname = "/v3/signin/identifier";
    parentLoc.search = "?continue=x";
    const loc = (w.top as Record<string, unknown>).location as Record<string, unknown>;
    expect(loc.href).toBe("https://accounts.google.com/v3/signin/identifier?continue=x");
    expect(loc.origin).toBe("https://accounts.google.com");
    expect(loc.protocol).toBe("https:");
    expect(loc.host).toBe("accounts.google.com");
    expect(loc.hostname).toBe("accounts.google.com");
    expect(loc.port).toBe("");
    expect(loc.pathname).toBe("/v3/signin/identifier");
    expect(loc.search).toBe("?continue=x");
    expect(String(loc)).toBe("https://accounts.google.com/v3/signin/identifier?continue=x");
  });

  it("keeps the frame-detection identity a real browser answers (top.location !== location)", () => {
    const { w } = makeBscWin();
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "off", "on", load, "on");
    w.__zlVO = "https://accounts.google.com";
    const t = w.top as Record<string, unknown>;
    /* the run-16 frame lie must not return: the ancestor's location
       is a separate object from this realm's own location view */
    expect(t.location).not.toBe(w.location);
    expect(t.location).not.toBe(w.__zl);
  });

  it("fails closed: without the __zlVO marker the native windows stand", () => {
    const { w, natTop, natParent } = makeBscWin();
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "off", "on", load, "on");
    expect(w.top).toBe(natTop);
    expect(w.parent).toBe(natParent);
  });

  it("fails closed on an unparseable __zlVO", () => {
    const { w, natTop } = makeBscWin();
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "off", "on", load, "on");
    w.__zlVO = "not a url";
    expect(w.top).toBe(natTop);
  });

  it("installs nothing outside the sentinel mark (page realm keeps native top/parent)", () => {
    const { w, natTop, natParent } = makeBscWin();
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "on", "off", load, "on"); /* doc scope off */
    w.__zlVO = "https://accounts.google.com";
    expect(w.top).toBe(natTop);
    expect(w.parent).toBe(natParent);
  });

  it("installs nothing when the origin gate is off", () => {
    const { w, natTop } = makeBscWin();
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "native", "off", "on", load, "on");
    expect(w.top).toBe(natTop);
  });

  it("forwards navigation and postMessage to the native parent", () => {
    const { w, natParent, parentLoc } = makeBscWin();
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "off", "on", load, "on");
    w.__zlVO = "https://accounts.google.com";
    const t = w.top as Record<string, unknown>;
    (t.location as { assign(u: string): void }).assign("/next");
    expect(parentLoc.assign).toHaveBeenCalledWith("/next");
    (t as { postMessage(...a: unknown[]): void }).postMessage("m", "https://accounts.google.com");
    expect(natParent.postMessage).toHaveBeenCalledWith("m", "https://accounts.google.com");
  });

  it("mirrors the native descriptor shape (enumerable, configurable) without new keys", () => {
    const { w } = makeBscWin();
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "off", "on", load, "on");
    for (const k of ["top", "parent"]) {
      const d = Object.getOwnPropertyDescriptor(w, k);
      expect(d?.enumerable).toBe(true);
      expect(d?.configurable).toBe(true);
      expect(typeof d?.get).toBe("function");
    }
  });

  it("is idempotent across repeated applies (the once-gate covers the view)", () => {
    const { w } = makeBscWin();
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "off", "on", load, "on");
    w.__zlVO = "https://accounts.google.com";
    const first = w.top;
    applyEvalShim(w, "virtual", "off", "on", load, "on");
    expect(w.top).toBe(first);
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
