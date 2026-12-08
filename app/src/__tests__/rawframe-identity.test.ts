import { describe, expect, it } from "vitest";
import { applyPostMessage } from "../bootstrap/postmsg";

/* #714 gsign-b10: raw-frame-identity mode. contentWindow stays the real
   child window (its own postMessage slot patched for the virtual
   targetOrigin) and window.parent stays native. The botguard frame-graph
   identity checks (ev.source === contentWindow) then compare native
   objects on both sides. */

function fakeParent(origin = "https://engine.example") {
  const pmCalls: { m: unknown; t: unknown; n: number }[] = [];
  const childPmCalls: { m: unknown; t: unknown; n: number }[] = [];
  const childWin: Record<string, unknown> = {
    location: { origin },
    postMessage: (...a: unknown[]) => {
      childPmCalls.push({ m: a[0], t: a[1], n: a.length });
    },
  };
  const parent: Record<string, unknown> = {
    location: { origin },
    postMessage: (...a: unknown[]) => {
      pmCalls.push({ m: a[0], t: a[1], n: a.length });
    },
  };
  const iframe = {
    contentWindow: childWin,
    tagName: "IFRAME",
  };
  const proto: Record<string, unknown> = {};
  Object.defineProperty(proto, "contentWindow", {
    get(this: { contentWindow?: unknown }) {
      return this.contentWindow;
    },
    configurable: true,
  });
  const w: Record<string, unknown> = {
    location: { origin },
    postMessage: (...a: unknown[]) => {
      pmCalls.push({ m: a[0], t: a[1], n: a.length });
    },
    parent,
    self: null,
    HTMLIFrameElement: { prototype: proto },
    document: {
      querySelectorAll: (sel: string) => (sel.includes("iframe") ? [iframe] : []),
    },
  };
  (w as { self?: unknown }).self = w;
  (iframe as { ownerDocument?: unknown }).ownerDocument = { defaultView: w };
  return { w, parent, childWin, iframe, pmCalls, childPmCalls };
}

describe("raw-frame identity (#714 gsign-b10)", () => {
  it("contentWindow returns the REAL child window in raw mode", () => {
    const { w, childWin, iframe } = fakeParent();
    applyPostMessage(w, true);
    const proto = (w.HTMLIFrameElement as { prototype: Record<string, unknown> }).prototype as Record<string, unknown>;
  const getter = Object.getOwnPropertyDescriptor(proto, "contentWindow")!.get as (this: unknown) => unknown;
    const cw = getter.call(iframe);
    expect(cw).toBe(childWin);
  });

  it("patches the raw child's postMessage slot for the virtual targetOrigin", () => {
    const { w, childWin, childPmCalls } = fakeParent();
    applyPostMessage(w, true);
    const proto = (w.HTMLIFrameElement as { prototype: Record<string, unknown> }).prototype as Record<string, unknown>;
  const getter = Object.getOwnPropertyDescriptor(proto, "contentWindow")!.get as (this: unknown) => unknown;
    getter.call({ contentWindow: childWin } as unknown);
    // The raw window's own slot is now patched: a foreign targetOrigin rewrites.
    (childWin.postMessage as unknown as (m: unknown, t: unknown) => void)("m", "https://accounts.google.com");
    expect(childPmCalls).toHaveLength(1);
    expect(childPmCalls[0].t).toBe("https://engine.example");
  });

  it("window.parent stays the native parent object in raw mode", () => {
    const { w, parent } = fakeParent();
    applyPostMessage(w, true);
    expect(w.parent).toBe(parent);
  });

  it("proxy mode (default) still mints a proxy for contentWindow", () => {
    const { w, childWin, iframe } = fakeParent();
    applyPostMessage(w);
    const proto = (w.HTMLIFrameElement as { prototype: Record<string, unknown> }).prototype as Record<string, unknown>;
  const getter = Object.getOwnPropertyDescriptor(proto, "contentWindow")!.get as (this: unknown) => unknown;
    const cw = getter.call(iframe);
    expect(cw).not.toBe(childWin);
  });
});
