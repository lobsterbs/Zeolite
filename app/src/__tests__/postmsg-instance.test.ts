import { describe, expect, it } from "vitest";
import { applyPostMessage, applySenderShim, childProxyByFrame } from "../bootstrap/postmsg";



type AnyRecord = Record<string, any>;

function frameRealm(origin: string) {
  const win: AnyRecord = {
    location: { origin },
    postMessage: () => {},
    addEventListener: () => {},
  };
  win.parent = win; /* top-level realm: the parent half stays inert */
  const leaf: AnyRecord = {
    location: { origin },
    postMessage: () => {},
    addEventListener: () => {},
  };
  leaf.parent = leaf;
  leaf.window = leaf;
  const proto: AnyRecord = {};
  Object.defineProperty(proto, "contentWindow", {
    get() {
      return leaf;
    },
    configurable: true,
    enumerable: true,
  });
  const el: AnyRecord = Object.create(proto);
  win.HTMLIFrameElement = { prototype: proto };
  win.document = { querySelectorAll: (_q: string) => [el] };
  return { win, leaf, proto, el };
}

describe("cross-instance child-proxy identity (#533)", () => {
  it("converges the getter proxy and the relabel proxy when two module instances shim one realm", async () => {
    const pmB = (await import("../bootstrap/postmsg?zlinstance")) as unknown as typeof import("../bootstrap/postmsg");
    const { win: mid, leaf, proto, el } = frameRealm("https://engine.example");

    
    applySenderShim(mid);
    
    pmB.applyPostMessage(leaf);
    pmB.applyPostMessage(mid);

    /* The live getter serves instance A's mint... */
    const getter = Object.getOwnPropertyDescriptor(proto, "contentWindow")!.get!;
    const viaGetter = getter.call(el);
    
    const viaRelabel = childProxyByFrame(mid, "https://engine.example", leaf);
    const viaRelabelB = pmB.childProxyByFrame(mid, "https://engine.example", leaf);

    expect(typeof viaGetter).toBe("object");
    expect(viaGetter).toBe(viaRelabel);
    expect(viaRelabel).toBe(viaRelabelB);
    expect(viaGetter).toBe(el.contentWindow);
  });

  it("keeps distinct children on distinct proxies (one child window, one origin key)", async () => {
    const pmB = (await import("../bootstrap/postmsg?zlinstance")) as unknown as typeof import("../bootstrap/postmsg");
    const a = frameRealm("https://engine.example");
    const b = frameRealm("https://engine.example");
    applyPostMessage(a.leaf);
    pmB.applyPostMessage(b.leaf);

    const pa = childProxyByFrame(a.win, "https://engine.example", a.leaf);
    const pb = pmB.childProxyByFrame(b.win, "https://engine.example", b.leaf);
    expect(pa).toBeDefined();
    expect(pb).toBeDefined();
    expect(pa).not.toBe(pb);
  });
});
