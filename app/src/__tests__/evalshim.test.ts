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
    applyEvalShim(w, "native", "on", vi.fn());
    expect(w.eval).toBe(native);
    expect(w.__zlEvalShim).toBeUndefined();
  });

  it("installs nothing when eval-shim is off (the run-18 default disarm)", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", undefined, load);
    applyEvalShim(w, "virtual", "off", load);
    expect(w.eval).toBe(native);
    expect(load).not.toHaveBeenCalled();
    expect(w.__zlEvalShim).toBeUndefined();
  });

  it("installs nothing without a currentScript src", () => {
    const { w, native } = makeWin();
    const load = vi.fn();
    applyEvalShim(w, "virtual", "on", load);
    expect(w.eval).toBe(native);
    expect(load).not.toHaveBeenCalled();
  });

  it("wraps eval and loads the sibling module once, derived from the bootstrap src", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "on", load);
    expect(w.eval).not.toBe(native);
    expect(load).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledWith("https://engine.host/zlsw/evalrw.js");
  });

  it("is once-per-realm", () => {
    const { w } = makeWin("https://engine.host/zlsw/bootstrap.js");
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "on", load);
    applyEvalShim(w, "virtual", "on", load);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("passes strings through unchanged before the renamer lands (fail-closed)", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    applyEvalShim(w, "virtual", "on", vi.fn(() => Promise.resolve()));
    const out = (w.eval as (s: string) => unknown)("location.origin");
    expect(out).toBe("native-result");
    expect(native).toHaveBeenCalledWith("location.origin");
  });

  it("renames string sources through __zlRG and passes the rest of the args", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    applyEvalShim(w, "virtual", "on", vi.fn(() => Promise.resolve()));
    w.__zlRG = (js: string) => js.replace("location", "__zl");
    const out = (w.eval as (...a: unknown[]) => unknown)("location.origin", "extra");
    expect(out).toBe("native-result");
    expect(native).toHaveBeenCalledWith("__zl.origin", "extra");
  });

  it("fails closed when the renamer throws", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    applyEvalShim(w, "virtual", "on", vi.fn(() => Promise.resolve()));
    w.__zlRG = () => {
      throw new Error("boom");
    };
    (w.eval as (s: string) => unknown)("location.origin");
    expect(native).toHaveBeenCalledWith("location.origin");
  });

  it("returns non-string arguments unchanged", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    applyEvalShim(w, "virtual", "on", vi.fn(() => Promise.resolve()));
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
    applyEvalShim(w, "virtual", "on", () => Promise.resolve());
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
    applyEvalShim(w, "virtual", "on", vi.fn(() => Promise.resolve()));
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
    applyEvalShim(w, "virtual", "on", () => Promise.resolve());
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
    applyEvalShim(w, "virtual", "on", () => Promise.resolve());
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
      applyEvalShim(w, "virtual", "on", () => Promise.resolve());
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
    applyEvalShim(w, "virtual", "on", () => Promise.resolve());
    expect(w.__zlEvalShim).toBe(true);
    expect(Object.keys(w)).not.toContain("__zlEvalShim");
    expect(Object.getOwnPropertyDescriptor(w, "__zlEvalShim")?.enumerable).toBe(false);
  });
});

