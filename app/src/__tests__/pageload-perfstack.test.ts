import { describe, expect, it } from "vitest";

import { bscframeDoc, initScript } from "../pageload";

/* #wave2: the perf-stack arm key rides the init script as a mode
   string only when the site opted in; the #32 leak property (no
   destination data in the injected script) must hold with it on. */

describe("initScript perfStack mark (#wave2)", () => {
  it("emits perfStack only when armed", () => {
    const off = initScript("https://accounts.google.com/signin", null);
    expect(off).not.toContain("perfStack");
    const on = initScript("https://accounts.google.com/_/bscframe", null, "virtual", "off", "off", false, "on", "on", "on", "on");
    expect(on).toContain('"perfStack":"on"');
  });

  it("carries no destination data with the mark on (the #32 property)", () => {
    const dest = "https://accounts.google.com/_/bscframe?continue=x";
    const out = initScript(dest, null, "virtual", "off", "off", false, "on", "on", "on", "on");
    expect(out).not.toContain("accounts.google.com");
    expect(out).not.toContain("https://accounts.google.com");
    /* the hostless vpath carrying the path is the #236/#144 design, not a leak */
  });

  it("bscframeDoc still matches only the sentinel path", () => {
    expect(bscframeDoc("https://accounts.google.com/_/bscframe")).toBe(true);
    expect(bscframeDoc("https://accounts.google.com/signin")).toBe(false);
    expect(bscframeDoc("https://accounts.google.com/_/bscframex")).toBe(false);
  });
});
