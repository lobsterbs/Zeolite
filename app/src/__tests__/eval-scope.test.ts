import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/* #726/#708: the eval-scope repro, the three behaviours:
   - the AST wrap (ScramJet style): a direct eval inside a
     function keeps LOCAL scope, and the wrapped program reads the
     VIRTUAL origin through the renamer.
   - the convicted Proxy lane: replacing the eval binding converts
     the syntactically direct eval into an indirect eval - the
     local binding is gone (ReferenceError). Pin-230.
   - the unarmed lane: the program reads the native origin - the
     exact miss the fix targets. */

beforeEach(() => {
  /* the native origin stand-in: what a native read reports inside
     the proxied realm (the engine origin). */
  vi.stubGlobal("location", { origin: "https://engine.example" });
});
afterEach(() => vi.unstubAllGlobals());

describe("direct-eval scope semantics (#726/#708)", () => {
  it("keeps local scope and reads the virtual origin through the wrap", () => {
    const renamer = (js: string): string => js.replace(/\blocation\b/g, "__zl");
    /* the rewriter's exact output shape: the callee stays the bare
       eval identifier, only the first argument is wrapped, the
       rest pass through (native eval ignores them). */
    const wrapped = new Function(
      "__zlRG",
      "__zl",
      `return (function () {
        var local = 42;
        return eval(__zlRG("local + '@' + location.origin"), "ignored");
      })();`,
    );
    expect(wrapped(renamer, { origin: "https://accounts.google.com" })).toBe(
      "42@https://accounts.google.com",
    );
  });

  it("loses local scope under the eval-binding Proxy (the pin-230 conviction)", () => {
    const proxied = new Function(`
      var eval = new Proxy(globalThis.eval, {
        apply(t, _ia, args) { return Reflect.apply(t, undefined, args); },
      });
      return (function () {
        var local = 42;
        try { return eval("local"); } catch (e) { return "ERR:" + e.constructor.name; }
      })();
    `);
    expect(proxied()).toBe("ERR:ReferenceError");
  });

  it("reads the native origin when unwrapped (the unarmed lane)", () => {
    const native = new Function(`
      return (function () {
        var local = 42;
        return eval("local + '@' + location.origin");
      })();
    `);
    expect(native()).toBe("42@https://engine.example");
  });
});
