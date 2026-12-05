import { describe, expect, it } from "vitest";
import { applyNavGuard } from "../bootstrap/navguard";

const LOC = "https://engine.host/j/abc";
const ENGINE = "https://engine.host";

/* #714 B4: document.referrer of an EMBEDDED virtual frame must report
   the parent realm's virtual origin (__zlVO, origin-only form as a real
   browser stamps under strict-origin-when-cross-origin), while a TOP
   virtual frame keeps "" like a direct navigation. Minimal fake realm:
   applyNavGuard guards every other surface, so only document + parent
   matter here. */

function makeEnv(parent?: Record<string, any>) {
  const w: Record<string, any> = { document: {} };
  w.parent = parent ?? w; /* default: top frame */
  applyNavGuard(w, LOC, ENGINE);
  return w;
}

describe("document.referrer realm split (#714 B4)", () => {
  it("top frame reports the empty string", () => {
    const w = makeEnv();
    expect(w.parent).toBe(w);
    expect((w.document as Document).referrer).toBe("");
  });

  it("embedded frame reports the parent realm's __zlVO origin", () => {
    const parent: Record<string, any> = { __zlVO: "https://accounts.google.com" };
    const w = makeEnv(parent);
    expect(w.parent).not.toBe(w);
    expect((w.document as Document).referrer).toBe("https://accounts.google.com/");
  });

  it("embedded frame with a non-string or missing parent marker falls back to \"\"", () => {
    expect((makeEnv({}).document as Document).referrer).toBe("");
    expect((makeEnv({ __zlVO: 42 }).document as Document).referrer).toBe("");
    expect((makeEnv({ __zlVO: "" }).document as Document).referrer).toBe("");
  });

  it("embedded frame whose parent throws on cross-realm access falls back to \"\"", () => {
    const parent: Record<string, any> = {};
    Object.defineProperty(parent, "__zlVO", {
      configurable: true,
      get() {
        throw new Error("cross-origin access");
      },
    });
    const w = makeEnv(parent);
    expect((w.document as Document).referrer).toBe("");
  });

  it("never leaks the engine ?url= plaintext through the getter", () => {
    const parent: Record<string, any> = { __zlVO: "https://accounts.google.com" };
    const w = makeEnv(parent);
    const r = (w.document as Document).referrer;
    expect(r).not.toContain("engine.host");
    expect(r).not.toContain("url=");
  });
});
