import { describe, expect, it, vi } from "vitest";
import { applySCTextShim } from "../bootstrap/sctextshim";

/* Fake realm: the Chromium accessor shape - Node.prototype carries
   textContent, HTMLScriptElement.prototype carries its OWN
   textContent plus the "text" alias - a plain per-instance store,
   an injectable renamer, and a self top for the frame flag. */
type AnyRecord = Record<string, unknown>;

function descriptor(): PropertyDescriptor {
  return {
    get(this: AnyRecord) {
      return this.stored as string;
    },
    set(this: AnyRecord, v: unknown) {
      this.stored = String(v);
    },
    configurable: true,
    enumerable: true,
  };
}

function makeWin(sub = false) {
  class FakeNode {
    stored = "";
  }
  Object.defineProperty(FakeNode.prototype, "textContent", descriptor());
  class FakeScript extends FakeNode {
    type = "";
  }
  Object.defineProperty(FakeScript.prototype, "textContent", descriptor());
  Object.defineProperty(FakeScript.prototype, "text", descriptor());
  const w: AnyRecord = { Node: FakeNode, HTMLScriptElement: FakeScript };
  w.top = sub ? { other: true } : w;
  const rename = vi.fn((js: string) => js.replace(/\blocation\b/g, "__zl"));
  w.__zlRG = rename;
  return { w, FakeNode, FakeScript, rename };
}

function accSet(proto: object, key: string) {
  return Object.getOwnPropertyDescriptor(proto, key)?.set;
}

describe("applySCTextShim (the #708 script-text lane)", () => {
  it("installs nothing when the site gate is off", () => {
    const { w, FakeScript } = makeWin();
    const before = accSet(FakeScript.prototype, "textContent");
    applySCTextShim(w, "native", "on");
    expect(w.__zlSCTShim).toBeUndefined();
    expect(accSet(FakeScript.prototype, "textContent")).toBe(before);
  });

  it("installs nothing when eval-shim is off (the run-18 default disarm)", () => {
    const { w } = makeWin();
    applySCTextShim(w, "virtual", "off");
    applySCTextShim(w, "virtual", undefined);
    expect(w.__zlSCTShim).toBeUndefined();
  });

  it("renames script text on set, returns the original on read", () => {
    const { w, FakeScript, rename } = makeWin();
    applySCTextShim(w, "virtual", "on");
    const s = new FakeScript() as unknown as AnyRecord;
    s.textContent = "location.href;";
    expect(s.stored).toBe("__zl.href;");
    expect(s.textContent).toBe("location.href;");
    expect(rename).toHaveBeenCalledWith("location.href;", false);
  });

  it("renames through the text alias with a shared read-back", () => {
    const { w, FakeScript } = makeWin();
    applySCTextShim(w, "virtual", "on");
    const s = new FakeScript() as unknown as AnyRecord;
    s.text = "location.x";
    expect(s.stored).toBe("__zl.x");
    expect(s.text).toBe("location.x");
    expect(s.textContent).toBe("location.x");
  });

  it("leaves non-script nodes byte-identical", () => {
    const { w, FakeNode, rename } = makeWin();
    applySCTextShim(w, "virtual", "on");
    const n = new FakeNode() as unknown as AnyRecord;
    n.textContent = "location.href";
    expect(n.stored).toBe("location.href");
    expect(rename).not.toHaveBeenCalled();
  });

  it("fails closed when the renamer throws", () => {
    const { w, FakeScript } = makeWin();
    applySCTextShim(w, "virtual", "on");
    w.__zlRG = () => {
      throw new Error("boom");
    };
    const s = new FakeScript() as unknown as AnyRecord;
    s.textContent = "location.href";
    expect(s.stored).toBe("location.href");
  });

  it("fails closed before the renamer publishes", () => {
    const { w, FakeScript, rename } = makeWin();
    applySCTextShim(w, "virtual", "on");
    delete w.__zlRG;
    const s = new FakeScript() as unknown as AnyRecord;
    s.textContent = "location.href";
    expect(s.stored).toBe("location.href");
    expect(rename).not.toHaveBeenCalled();
  });

  it("passes non-string and empty values natively", () => {
    const { w, FakeScript, rename } = makeWin();
    applySCTextShim(w, "virtual", "on");
    const s = new FakeScript() as unknown as AnyRecord;
    s.textContent = null;
    expect(s.stored).toBe("null");
    s.textContent = "";
    expect(s.stored).toBe("");
    expect(rename).not.toHaveBeenCalled();
  });

  it("skips data-block script types", () => {
    const { w, FakeScript, rename } = makeWin();
    applySCTextShim(w, "virtual", "on");
    const s = new FakeScript() as unknown as AnyRecord;
    s.type = "application/json";
    s.textContent = "location.href";
    expect(s.stored).toBe("location.href");
    expect(rename).not.toHaveBeenCalled();
    s.type = "module";
    s.textContent = "location.href";
    expect(s.stored).toBe("__zl.href");
  });

  it("rides the frame flag in a subframe realm", () => {
    const { w, FakeScript, rename } = makeWin(true);
    applySCTextShim(w, "virtual", "on");
    const s = new FakeScript() as unknown as AnyRecord;
    s.textContent = "location.href";
    expect(rename).toHaveBeenCalledWith("location.href", true);
  });

  it("is once per realm", () => {
    const { w, FakeScript } = makeWin();
    applySCTextShim(w, "virtual", "on");
    const after = accSet(FakeScript.prototype, "textContent");
    applySCTextShim(w, "virtual", "on");
    expect(accSet(FakeScript.prototype, "textContent")).toBe(after);
  });

  it("keeps the descriptor an accessor", () => {
    const { w, FakeScript } = makeWin();
    applySCTextShim(w, "virtual", "on");
    const d = Object.getOwnPropertyDescriptor(FakeScript.prototype, "textContent");
    expect(typeof d?.get).toBe("function");
    expect(typeof d?.set).toBe("function");
    expect(d?.configurable).toBe(true);
  });

  it("stores nothing when the rename changes nothing", () => {
    const { w, FakeScript } = makeWin();
    applySCTextShim(w, "virtual", "on");
    const s = new FakeScript() as unknown as AnyRecord;
    s.textContent = "plain";
    expect(s.stored).toBe("plain");
    expect(s.textContent).toBe("plain");
  });

  it("falls back to the Node.prototype trap when the script prototype lacks the own accessor", () => {
    /* the pre-79b4e449 shape: only Node.prototype carries
       textContent; the trap installs there and the instanceof gate
       narrows it to script elements. */
    class FakeNode {
      stored = "";
      type = "";
    }
    Object.defineProperty(FakeNode.prototype, "textContent", descriptor());
    class FakeScript extends FakeNode {}
    const w: AnyRecord = { Node: FakeNode, HTMLScriptElement: FakeScript };
    const rename = vi.fn((js: string) => js.replace(/\blocation\b/g, "__zl"));
    w.__zlRG = rename;
    applySCTextShim(w, "virtual", "on");
    const s = new FakeScript() as unknown as AnyRecord;
    s.textContent = "location.href";
    expect(s.stored).toBe("__zl.href");
    const n = new FakeNode() as unknown as AnyRecord;
    n.textContent = "location.href";
    expect(n.stored).toBe("location.href");
    expect(rename).toHaveBeenCalledTimes(1);
  });
});
