import { describe, expect, it, vi } from "vitest";

import { applyEvalShim } from "../bootstrap/evalshim";

/* #wave2 rows 11/12: the eval shim installs the perf/stack relabel
   seam from the window.__ZL init mark when perf-stack is "on", in any
   virtual-origin realm, independent of the eval lane keys. */

function makeWin(perfStack?: "on") {
  const w: Record<string, unknown> = {
    eval: vi.fn(),
    document: { currentScript: { src: "https://engine.host/zlsw/bootstrap.js" } },
    location: { origin: "https://engine.host" },
    __zlVO: "https://accounts.google.com",
    performance: { getEntries: () => [{ name: "https://engine.host/x-web/assets/abc.js" }] },
    Error,
  };
  if (perfStack) w.__ZL = { site: "t", vpath: "/", perfStack };
  return w;
}

describe("applyEvalShim perf-stack arm (#wave2)", () => {
  it("installs the perf/stack seam when the init mark is on", () => {
    const w = makeWin("on");
    applyEvalShim(w, "virtual", "off", "off", vi.fn(() => Promise.resolve()), "on", "off", "off");
    expect(w.__zlPerfStack).toBe(true);
    const perf = w.performance as { getEntries(): Array<{ name: string }> };
    expect(perf.getEntries()[0].name).toBe("https://accounts.google.com/x-web/assets/abc.js");
  });

  it("leaves performance native when the mark is absent or the site is not virtual-origin", () => {
    const w = makeWin();
    applyEvalShim(w, "virtual", "off", "off", vi.fn(() => Promise.resolve()), "on", "off", "off");
    expect(w.__zlPerfStack).toBeUndefined();
    const w2 = makeWin("on");
    applyEvalShim(w2, "native", "off", "off", vi.fn(() => Promise.resolve()), "on", "off", "off");
    expect(w2.__zlPerfStack).toBeUndefined();
  });
});
