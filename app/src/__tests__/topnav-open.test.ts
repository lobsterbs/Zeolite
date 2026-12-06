import { describe, expect, it, vi } from "vitest";

/* window.open(url, "_top" | "_parent") from an embedded realm must
   reach the embedder through the same handoff as a target=_top
   anchor (#558). Driving the original open on the named window
   navigated the embedder's own document to a content-origin URL. */
const embedPopup = vi.fn();
vi.mock("../bootstrap/embedsync", () => ({ embedPopup, popupFacade: () => null }));

const { applyNavGuard, navEncode } = await import("../bootstrap/navguard");

function realm() {
  const OW = vi.fn(() => ({}));
  const top = { tag: "top" };
  const parent = { tag: "parent" };
  const w: Record<string, any> = {
    open: OW,
    top,
    parent,
    HTMLAnchorElement: { prototype: {} },
    HTMLIFrameElement: { prototype: {} },
    HTMLFormElement: { prototype: {} },
    HTMLLinkElement: { prototype: {} },
    HTMLScriptElement: { prototype: {} },
  };
  applyNavGuard(w, "https://engine.host/j/abc", "https://engine.host");
  return { w, OW, top, parent };
}

describe("window.open _top/_parent embedder handoff", () => {
  it("hands _top and _parent to the embedder and never opens natively", () => {
    embedPopup.mockReset().mockReturnValue(true);
    const { w, OW, top, parent } = realm();
    expect(w.open("https://real.site/a", "_top")).toBe(top);
    expect(w.open("https://real.site/b", "_PARENT")).toBe(parent);
    expect(OW).not.toHaveBeenCalled();
    expect(embedPopup.mock.calls.map((c) => [c[1], c[3]])).toEqual([
      ["https://real.site/a", true],
      ["https://real.site/b", true],
    ]);
  });

  it("keeps the native drive when no embedder is live", () => {
    embedPopup.mockReset().mockReturnValue(false);
    const { w, OW } = realm();
    w.open("https://real.site/a", "_top");
    expect(OW).toHaveBeenCalledWith(navEncode("https://real.site/a"), "_top", undefined);
  });

  it("leaves _self and named popups on their own paths", () => {
    embedPopup.mockReset().mockReturnValue(false);
    const { w } = realm();
    w.open("https://real.site/a", "_self");
    expect(embedPopup.mock.calls.some((c) => c[3] === true)).toBe(false);
  });
});
