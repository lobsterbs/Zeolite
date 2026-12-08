import { describe, expect, it } from "vitest";

import { applyPerfStackShim } from "../bootstrap/perfstack";
import { b64uEncode } from "../codec";



const ENGINE = "https://engine.example";
const VO = "https://accounts.google.com";

function makeWin() {
  const entries = [
    { name: `${ENGINE}/j/${b64uEncode(new TextEncoder().encode("https://accounts.google.com/_/bscframe"))}`, entryType: "resource", toString() { return this.name; } },
    { name: `${ENGINE}/j/notakeyedtoken!!`, entryType: "resource", toString() { return this.name; } },
    { name: "https://cdn.example/lib.js", entryType: "resource", toString() { return this.name; } },
    { name: `${ENGINE}/zl/AVeT0uG0tCBwzFC1hCq4ZL0jW8DXOIC6HPtqcg4Kbv5o`, entryType: "resource", toString() { return this.name; } },
    { name: `${ENGINE}/zlsw/navset?h=ATOyQYGBkiVXLGs1crrXX`, entryType: "resource", toString() { return this.name; } },
    { name: `${ENGINE}/x-web/x-web/assets/BbyB4wXk.js`, entryType: "resource", toString() { return this.name; } },
  ];
  const perf = {
    getEntries: () => entries.slice(),
    getEntriesByName: (n: string) => entries.filter((e) => e.name === n),
    getEntriesByType: (t: string) => entries.filter((e) => e.entryType === t),
  };
  const w: Record<string, unknown> = {
    location: { origin: ENGINE },
    __zlVO: VO,
    performance: perf,
    PerformanceObserver: class {
      constructor(public cb: (list: unknown, obs: unknown) => void) {}
    },
    Error,
  };
  return { w, entries };
}

describe("applyPerfStackShim (#wave2 rows 11/12, #812 drop)", () => {
  it("is once per realm and non-enumerable", () => {
    const { w } = makeWin();
    applyPerfStackShim(w);
    applyPerfStackShim(w);
    expect(w.__zlPerfStack).toBe(true);
    expect(Object.keys(w)).not.toContain("__zlPerfStack");
  });

  it("relabels getEntries* names: decoded route kept, engine-internal dropped, path-shaped swapped, third-party untouched", () => {
    const { w } = makeWin();
    applyPerfStackShim(w);
    const perf = w.performance as {
      getEntries(): Array<{ name: string }>;
      getEntriesByType(t: string): Array<{ name: string }>;
    };
    const names = perf.getEntries().map((e: { name: string }) => e.name);
    
    expect(names).toEqual([
      "https://accounts.google.com/_/bscframe",
      "https://cdn.example/lib.js",
      `${VO}/x-web/x-web/assets/BbyB4wXk.js`,
    ]);
    expect(perf.getEntriesByType("resource").map((e: { name: string }) => e.name)).toEqual(names);
  });

  it("wraps PerformanceObserver callbacks' entry list (engine-internal dropped)", () => {
    const { w } = makeWin();
    applyPerfStackShim(w);
    let got: unknown;
    const PO = w.PerformanceObserver as new (cb: (l: unknown, o: unknown) => void) => unknown;
    const list = { getEntries: () => [{ name: `${ENGINE}/j/abc` }, { name: `${ENGINE}/zlsw/navset?h=x` }, { name: `${ENGINE}/x-web/a.js` }] };
    const obs = new PO((l) => { got = l; });
    (obs as unknown as { cb: (l: unknown, o: unknown) => void }).cb(list, obs);
    const out = (got as { getEntries(): Array<{ name: string }> }).getEntries();
    expect(out.map((e: { name: string }) => e.name)).toEqual([`${VO}/x-web/a.js`]);
  });

  it("rewrites engine-route URLs in Error.prepareStackTrace frames", () => {
    const { w } = makeWin();
    const E = w.Error as ErrorConstructor & { prepareStackTrace?: unknown };
    let seen: unknown;
    E.prepareStackTrace = (_e: Error, sites: Array<{ getFileName(): unknown }>) => {
      seen = sites.map((s) => s.getFileName());
      return "stack";
    };
    applyPerfStackShim(w);
    const site = {
      getFileName: () => `${ENGINE}/j/${b64uEncode(new TextEncoder().encode("https://accounts.google.com/x.js"))}`,
      toString() { return "at foo"; },
    };
    const out = (E.prepareStackTrace as (e: Error, s: unknown[]) => string)(new Error("boom"), [site]);
    expect(out).toBe("stack");
    expect(seen).toEqual(["https://accounts.google.com/x.js"]);
  });

  it("keeps engine-internal stack frames via origin swap, never dropped (#812)", () => {
    const { w } = makeWin();
    const E = w.Error as ErrorConstructor & { prepareStackTrace?: unknown };
    let seen: unknown;
    E.prepareStackTrace = (_e: Error, sites: Array<{ getFileName(): unknown }>) => {
      seen = sites.map((s) => s.getFileName());
      return "stack";
    };
    applyPerfStackShim(w);
    
    const site = { getFileName: () => `${ENGINE}/zl/opaque123`, toString() { return "at foo"; } };
    (E.prepareStackTrace as (e: Error, s: unknown[]) => string)(new Error("boom"), [site]);
    expect(seen).toEqual([`${VO}/zl/opaque123`]);
  });

  it("leaves a stack with no engine URLs to the previous formatter", () => {
    const { w } = makeWin();
    const E = w.Error as ErrorConstructor & { prepareStackTrace?: unknown };
    let calledWith: unknown;
    E.prepareStackTrace = (_e: Error, sites: unknown[]) => {
      calledWith = sites;
      return "native";
    };
    applyPerfStackShim(w);
    const site = { getFileName: () => "https://cdn.example/a.js", toString() { return "at a"; } };
    const out = (E.prepareStackTrace as (e: Error, s: unknown[]) => string)(new Error("x"), [site]);
    expect(out).toBe("native");
    expect(calledWith).toEqual([site]); /* the original CallSite object, not a proxy */
  });

  it("does nothing without the virtual origin marker (origin swap only when __zlVO exists)", () => {
    const { w } = makeWin();
    delete w.__zlVO;
    applyPerfStackShim(w);
    const perf = w.performance as { getEntries(): Array<{ name: string }> };
    const names = perf.getEntries().map((e: { name: string }) => e.name);
    
    expect(names).toEqual([
      "https://accounts.google.com/_/bscframe",
      "https://cdn.example/lib.js",
      `${ENGINE}/x-web/x-web/assets/BbyB4wXk.js`,
    ]);
  });
});
