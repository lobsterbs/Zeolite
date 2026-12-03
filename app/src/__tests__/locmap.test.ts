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
    expect(run("typeof Object.getOwnPropertyDescriptor(Object.prototype,'__zlLocation')")).toBe("object");
    const getter = run("Object.getOwnPropertyDescriptor(Object.prototype,'__zlLocation').get") as (this: unknown) => unknown;
    expect(getter.call(g)).toBe(zl);
  });

  it("resolves the document receiver to the virtual view", () => {
    const zl = { href: "https://accounts.google.com/v3/signin" };
    const { g, run } = realm({ __zl: zl, document: {} });
    applyLocMap(g);
    const getter = run("Object.getOwnPropertyDescriptor(Object.prototype,'__zlLocation').get") as (this: unknown) => unknown;
    expect(getter.call(g.document)).toBe(zl);
  });

  it("keeps other receivers on their own native semantics", () => {
    const { g, run } = realm({ __zl: { href: "virtual" } });
    applyLocMap(g);
    expect(run("(function(){var o={location:{href:'keep'}};return o['__zlLocation'].href})()")).toBe("keep");
    expect(run("({})['__zlLocation']")).toBe(undefined);
  });

  it("falls back to the native location without __zl", () => {
    const { g, run } = realm({ location: { href: "native" } });
    applyLocMap(g);
    expect(run("globalThis['__zlLocation'].href")).toBe("native");
  });

  it("hides the dispatch key from reflection on Object.prototype only", () => {
    const { g, run } = realm({});
    applyLocMap(g);
    expect(run("Object.getOwnPropertyNames(Object.prototype).indexOf('__zlLocation')")).toBe(-1);
    expect(run("Reflect.ownKeys(Object.prototype).indexOf('__zlLocation')")).toBe(-1);
    expect(run("Object.getOwnPropertyDescriptors(Object.prototype)['__zlLocation']")).toBe(undefined);
    expect(run("Object.getOwnPropertyNames({a:1}).join()")).toBe("a");
  });

  it("installs non-enumerable, non-deletable, native-named", () => {
    const { g, run } = realm({ __zl: { href: "v" } });
    applyLocMap(g);
    expect(run("Object.keys(Object.prototype).indexOf('__zlLocation')")).toBe(-1);
    expect(run("(function(){try{delete Object.prototype.__zlLocation}catch(e){}return typeof Object.getOwnPropertyDescriptor(Object.prototype,'__zlLocation')})()")).toBe("object");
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
    expect(run("Object.getOwnPropertyNames(Object.prototype).indexOf('__zlLocation')")).toBe(-1);
    expect(run("({})['__zlLocation']")).toBe(undefined);
  });

  /* #714: the pane's native ancestorOrigins lists the real embedder
     origin, so every proxied page could read the shell host without
     touching top or parent. */
  const fakeLocation = () => {
    function Location() {}
    Object.defineProperty(Location.prototype, "ancestorOrigins", {
      get: () => ({ marker: "native" }),
      configurable: true,
      enumerable: true,
    });
    return Location;
  };

  it("reports no ancestors for the committed virtual page", () => {
    const { g, run } = realm({ __zl: { href: "https://accounts.google.com/" }, Location: fakeLocation() });
    applyLocMap(g);
    expect(run("Location.prototype.ancestorOrigins.length")).toBe(0);
    expect(run("String(Location.prototype.ancestorOrigins.item(0))")).toBe("null");
    expect(run("Location.prototype.ancestorOrigins.contains('https://shell.example')")).toBe(false);
    expect(run("JSON.stringify([...Location.prototype.ancestorOrigins])")).toBe("[]");
    expect(run("Location.prototype.ancestorOrigins !== Location.prototype.ancestorOrigins")).toBe(true);
  });

  it("keeps the native ancestor list without __zl", () => {
    const { g, run } = realm({ Location: fakeLocation() });
    applyLocMap(g);
    expect(run("Location.prototype.ancestorOrigins.marker")).toBe("native");
  });
});
