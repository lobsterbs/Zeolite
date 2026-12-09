import { afterEach, describe, expect, it, vi } from "vitest";
import { applyNavGuard } from "../bootstrap/navguard";

const LOC = "https://engine.host/JetStream3.0/";
const ENGINE = "https://engine.host";

function makeDoc() {
  const proto: Record<string, any> = {
    write(...args: string[]) {},
    writeln(...args: string[]) {},
  };
  return { proto };
}

function makeWin(subframe: boolean) {
  const doc = makeDoc();
  const w: Record<string, any> = {
    Document: { prototype: doc.proto },
    RTCPeerConnection: function RTCPeerConnection() {},
    webkitRTCPeerConnection: function webkitRTCPeerConnection() {},
  };
  w.top = subframe ? {} : w;
  return { w, doc };
}

/* #842: a docwrite'd child realm must get its fetch hook BEFORE its
   docwrite'd scripts run, and the async MO/load re-arm must not
   clobber a fetch wrapper those scripts installed on top. */
class FakeIFrame {
  _win: Record<string, any>;
  _doc: Record<string, any>;
  listeners: Record<string, Array<() => void>> = {};
  tagName = "IFRAME";
  constructor(win: Record<string, any>, doc: Record<string, any>) {
    this._win = win;
    this._doc = doc;
  }
  get contentWindow() {
    return this._win;
  }
  get contentDocument() {
    return this._doc;
  }
  addEventListener(t: string, fn: () => void) {
    (this.listeners[t] ??= []).push(fn);
  }
  getAttribute() {
    return null;
  }
  setAttribute() {}
}

function makeChildRealm() {
  const { w: child, doc } = makeWin(true);
  child.location = { href: LOC, origin: ENGINE };
  const nativeFetch = function nativeFetch() {};
  child.fetch = nativeFetch;
  return { child, doc, nativeFetch };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("docwrite realm fetch arming (#842)", () => {
  it("arms a child realm's fetch synchronously at the contentDocument access", () => {
    const { w: parent } = makeWin(false);
    parent.HTMLIFrameElement = { prototype: FakeIFrame.prototype };
    applyNavGuard(parent, LOC, ENGINE);

    const { child, doc, nativeFetch } = makeChildRealm();
    const el = new FakeIFrame(child, doc);
    void el.contentDocument;

    /* the engine hook must be in place before any docwrite'd script runs */
    expect(child.fetch).not.toBe(nativeFetch);
  });

  it("does not clobber a page-installed fetch wrapper when the async guard path re-runs", () => {
    const { w: parent } = makeWin(false);
    parent.HTMLIFrameElement = { prototype: FakeIFrame.prototype };
    applyNavGuard(parent, LOC, ENGINE);

    const { child, doc } = makeChildRealm();
    const el = new FakeIFrame(child, doc);
    void el.contentDocument;

    /* the docwrite'd script installs its own wrapper (JetStream's
       preload-cache polyfill pattern) over the engine hook */
    const engineHook = child.fetch;
    const polyfill = async function polyfill() {};
    child.fetch = polyfill;

    /* the async MO/load path fires guardChild again for the same doc */
    const loads = el.listeners.load ?? [];
    expect(loads.length).toBeGreaterThan(0);
    for (const fn of loads) fn();
    void el.contentDocument;

    /* the wrapper stays outermost: applyReemit must not re-apply */
    expect(child.fetch).toBe(polyfill);
    expect(engineHook).not.toBe(polyfill);
  });
});
