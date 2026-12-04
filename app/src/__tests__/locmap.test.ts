import { describe, expect, it } from "vitest";
import vm from "node:vm";
import { applyLocMap } from "../bootstrap/locmap";

/* Every test builds a disposable vm realm: the dispatch accessor is
   non-configurable, so it must never touch the test worker's own
   Object.prototype. Seeding the sandbox before contextify exposes
   the values as realm globals. node:vm contextification does not
   guarantee receiver identity for property reads that cross the
   boundary, so the dispatch tests drive the getter with explicit
   receivers (the same references applyLocMap captured); inside-realm
   reads appear only as value probes. */
function realm(extra: Record<string, unknown> = {}) {
  const sandbox: Record<string, unknown> = { ...extra };
  const ctx = vm.createContext(sandbox as unknown as object);
  const g = vm.runInContext("globalThis", ctx) as Record<string, unknown>;
  return { g, run: (code: string) => vm.runInContext(code, ctx) };
}

describe("locmap alias dispatch (#726 residual wave)", () => {
  it("installs the accessor and resolves the window receiver to the virtual view", () => {
    const zl = { href: "https://accounts.google.com/v3/signin" };
    const { g, run } = realm({ __zl: zl });
    applyLocMap(g);
    expect(run("typeof Object.getOwnPropertyDescriptor(Object.prototype,Symbol.for('__zlLocation'))")).toBe("object");
    const getter = run("Object.getOwnPropertyDescriptor(Object.prototype,Symbol.for('__zlLocation')).get") as (this: unknown) => unknown;
    expect(getter.call(g)).toBe(zl);
  });

  it("resolves the document receiver to the virtual view", () => {
    const zl = { href: "https://accounts.google.com/v3/signin" };
    const { g, run } = realm({ __zl: zl, document: {} });
    applyLocMap(g);
    const getter = run("Object.getOwnPropertyDescriptor(Object.prototype,Symbol.for('__zlLocation')).get") as (this: unknown) => unknown;
    expect(getter.call(g.document)).toBe(zl);
  });

  it("keeps other receivers on their own native semantics", () => {
    const { g, run } = realm({ __zl: { href: "virtual" } });
    applyLocMap(g);
    expect(run("(function(){var o={location:{href:'keep'}};return o[Symbol.for('__zlLocation')].href})()")).toBe("keep");
    expect(run("({})[Symbol.for('__zlLocation')]")).toBe(undefined);
  });

  it("falls back to the native location without __zl", () => {
    const { g, run } = realm({ location: { href: "native" } });
    applyLocMap(g);
    expect(run("globalThis[Symbol.for('__zlLocation')].href")).toBe("native");
  });

  it("hides the dispatch key from reflection on Object.prototype only", () => {
    const { g, run } = realm({});
    applyLocMap(g);
    expect(run("Object.getOwnPropertyNames(Object.prototype).indexOf(Symbol.for('__zlLocation'))")).toBe(-1);
    expect(run("Reflect.ownKeys(Object.prototype).indexOf(Symbol.for('__zlLocation'))")).toBe(-1);
    expect(run("Object.getOwnPropertyDescriptors(Object.prototype)[Symbol.for('__zlLocation')]")).toBe(undefined);
    expect(run("Object.getOwnPropertyNames({a:1}).join()")).toBe("a");
  });

  it("filters __zl* shim marks from reflection on the realm window (row 13)", () => {
    const { g, run } = realm({
      __ZL: { vpath: "/" },
      __zl: { href: "https://accounts.google.com/v3/signin" },
      __zlVO: "https://accounts.google.com",
      __zlAnc: {},
      __zlRG: (s: string) => s,
      __zlEvalShim: true,
      real: 1,
    });
    applyLocMap(g);
    const isMark = "(k) => typeof k === 'string' && (k.startsWith('__zl') || k.startsWith('__ZL'))";
    expect(run(`Object.getOwnPropertyNames(globalThis).filter(${isMark}).join()`)).toBe("");
    expect(run(`Object.getOwnPropertySymbols(globalThis).length >= 0 && Reflect.ownKeys(globalThis).filter(${isMark}).length`)).toBe(0);
    const desc = run("Object.getOwnPropertyDescriptors(globalThis)") as Record<string, unknown>;
    expect(desc["__ZL"]).toBe(undefined);
    expect(desc["__zl"]).toBe(undefined);
    expect(desc["__zlVO"]).toBe(undefined);
    expect(desc["__zlAnc"]).toBe(undefined);
    expect(desc["__zlRG"]).toBe(undefined);
    expect(desc["__zlEvalShim"]).toBe(undefined);
    expect(desc["real"]).toBeDefined();
    // non-window targets keep their exact native answer, marks included.
    expect(run("Object.getOwnPropertyNames({__zl: 1, a: 2}).join()")).toBe("__zl,a");
    expect(run("Reflect.ownKeys({__ZL: 1}).join()")).toBe("__ZL");
  });

  it("installs non-enumerable, non-deletable, native-named", () => {
    const { g, run } = realm({ __zl: { href: "v" } });
    applyLocMap(g);
    expect(run("Object.keys(Object.prototype).indexOf(Symbol.for('__zlLocation'))")).toBe(-1);
    expect(run("(function(){try{delete Object.prototype[Symbol.for('__zlLocation')]}catch(e){}return typeof Object.getOwnPropertyDescriptor(Object.prototype,Symbol.for('__zlLocation'))})()")).toBe("object");
    expect(run("Object.getOwnPropertyDescriptor(Object.prototype,'location')")).toBe(undefined);
  });

  it("wraps reflection with the callable-Proxy toString ceiling", () => {
    const { g, run } = realm({});
    applyLocMap(g);
    expect(run("String(Object.getOwnPropertyNames)")).toBe("function () { [native code] }");
  });

  it("stays inert and silent on a sealed Object.prototype", () => {
    const { g, run } = realm({});
    run("Object.seal(Object.prototype)");
    expect(() => applyLocMap(g)).not.toThrow();
    expect(run("Object.getOwnPropertyNames(Object.prototype).indexOf(Symbol.for('__zlLocation'))")).toBe(-1);
    expect(run("({})[Symbol.for('__zlLocation')]")).toBe(undefined);
  });

  /* #714 / bscframe row 8: ancestorOrigins has no fix in THIS module.
     In Chromium it is an own, non-configurable accessor on the location
     instance and absent from Location.prototype, so no prototype patch
     reaches a real read. The closure lives on the renamed receiver: the
     __zl view in vloc.ts answers with a plausible empty DOMStringList
     (covered in vloc.test.ts). */
});
