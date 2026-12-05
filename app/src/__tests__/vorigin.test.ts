import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyVirtualOrigin } from "../bootstrap/vorigin";
import { applyPostMessage } from "../bootstrap/postmsg";
import { PAGE_MESSAGES } from "../cpgate";

type Listener = (ev: unknown) => unknown;

function fakeWindow(origin = "https://engine.example") {
  const listeners = new Map<string, Listener[]>();
  const w: Record<string, unknown> = {
    location: { origin },
    addEventListener: (t: unknown, l: unknown) => {
      const k = String(t);
      const arr = listeners.get(k) ?? [];
      arr.push(l as Listener);
      listeners.set(k, arr);
    },
    removeEventListener: (t: unknown, l: unknown) => {
      const arr = listeners.get(String(t));
      if (!arr) return;
      const i = arr.indexOf(l as Listener);
      if (i >= 0) arr.splice(i, 1);
    },
  };
  return { w, listeners };
}

function stubController() {
  const calls: Array<[unknown, unknown[]]> = [];
  vi.stubGlobal("navigator", {
    serviceWorker: {
      controller: {
        postMessage: (m: unknown, tr?: unknown[]) => {
          calls.push([m, tr ?? []]);
        },
      },
    },
  });
  return { calls };
}

const mkSender = (vo: string | null) => {
  const sender: Record<string, unknown> = {};
  if (vo !== null) Object.defineProperty(sender, "__zlVO", { value: vo });
  return sender;
};

const tick = () => new Promise((r) => setTimeout(r, 20));

describe("applyVirtualOrigin (#130)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("asks the controller for the virtual origin and marks the window", async () => {
    const { w } = fakeWindow();
    const { calls } = stubController();
    applyVirtualOrigin(w);
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toEqual({ type: "zl:getVirtualOrigin" });
    const port2 = (calls[0][1] as Array<{ postMessage: (m: unknown) => void }>)[0];
    port2.postMessage({ vo: "https://site.example" });
    await tick();
    expect(w.__zlVO).toBe("https://site.example");
    expect(Object.keys(w)).not.toContain("__zlVO"); // non-enumerable
  });

  it("installs no marker for a null origin (fail closed)", async () => {
    const { w } = fakeWindow();
    const { calls } = stubController();
    applyVirtualOrigin(w);
    const port2 = (calls[0][1] as Array<{ postMessage: (m: unknown) => void }>)[0];
    port2.postMessage({ vo: null });
    await tick();
    expect("__zlVO" in w).toBe(false);
  });

  it("keeps a same-virtual-site marked sender's engine-origin event for addEventListener (#132 follow-up)", () => {
    const { w, listeners } = fakeWindow();
    stubController();
    applyVirtualOrigin(w);
    Object.defineProperty(w, "__zlVO", { value: "https://site.example", configurable: true });
    const l = vi.fn();
    (w.addEventListener as unknown as (t: string, f: Listener) => void)("message", l);
    const fwd = listeners.get("message")?.[0];
    expect(fwd).toBeDefined();
    expect(fwd).not.toBe(l); // the page's function is wrapped
    const ev = {
      origin: "https://engine.example",
      source: mkSender("https://site.example"),
      data: "x",
    };
    (fwd as Listener)(ev);
    expect(l).toHaveBeenCalledTimes(1);
    expect(l.mock.calls[0][0]).toBe(ev); // same event object
    expect((ev as { origin: unknown }).origin).toBe("https://engine.example");
  });

  it("leaves unmarked senders and foreign-origin events untouched", () => {
    const { w, listeners } = fakeWindow();
    stubController();
    applyVirtualOrigin(w);
    const l = vi.fn();
    (w.addEventListener as unknown as (t: string, f: Listener) => void)("message", l);
    const fwd = listeners.get("message")?.[0] as Listener;
    const unmarked = { origin: "https://engine.example", source: mkSender(null) };
    fwd(unmarked);
    const foreign = { origin: "https://elsewhere.example", source: mkSender("https://site.example") };
    fwd(foreign);
    expect((unmarked as { origin: unknown }).origin).toBe("https://engine.example");
    expect((foreign as { origin: unknown }).origin).toBe("https://elsewhere.example");
    expect(l).toHaveBeenCalledTimes(2);
  });

  it("maps removeEventListener back to the wrapper", () => {
    const { w, listeners } = fakeWindow();
    stubController();
    applyVirtualOrigin(w);
    const l = vi.fn();
    (w.addEventListener as unknown as (t: string, f: Listener) => void)("message", l);
    expect(listeners.get("message")).toHaveLength(1);
    (w.removeEventListener as unknown as (t: string, f: Listener) => void)("message", l);
    expect(listeners.get("message")).toHaveLength(0);
  });

  it("re-labels and removes EventListener-object listeners like functions (#268)", () => {
    const { w, listeners } = fakeWindow();
    stubController();
    applyVirtualOrigin(w);
    const seen: unknown[] = [];
    const obj = { handleEvent: vi.fn((ev: unknown) => seen.push(ev)) };
    (w.addEventListener as unknown as (t: string, f: unknown) => void)("message", obj);
    const fwd = listeners.get("message")?.[0] as Listener;
    expect(fwd).toBeDefined();
    expect(fwd).not.toBe(obj); // the object is wrapped too
    const ev = {
      origin: "https://engine.example",
      source: mkSender("https://site.example"),
      data: "x",
    };
    (fwd as Listener)(ev);
    expect(obj.handleEvent).toHaveBeenCalledTimes(1);
    expect(obj.handleEvent.mock.calls[0][0]).toBe(ev); // same event object
    (w.removeEventListener as unknown as (t: string, f: unknown) => void)("message", obj);
    expect(listeners.get("message")).toHaveLength(0);
  });

  it("passes non-message registrations through unchanged", () => {
    const { w, listeners } = fakeWindow();
    stubController();
    applyVirtualOrigin(w);
    const l = vi.fn();
    (w.addEventListener as unknown as (t: string, f: Listener) => void)("click", l);
    expect(listeners.get("click")?.[0]).toBe(l);
  });

  it("re-labels source for window.onmessage assignments, same-VO origin stays native", () => {
    const { w } = fakeWindow();
    stubController();
    applyVirtualOrigin(w);
    Object.defineProperty(w, "__zlVO", { value: "https://site.example", configurable: true });
    const l = vi.fn();
    w.onmessage = l;
    const fwd = w.onmessage as Listener;
    expect(typeof fwd).toBe("function");
    const ev = {
      origin: "https://engine.example",
      source: mkSender("https://site.example"),
      data: "y",
    };
    fwd(ev);
    expect(l).toHaveBeenCalledTimes(1);
    expect((ev as { origin: unknown }).origin).toBe("https://engine.example");
  });

  it("installs nothing without a controller (honest absence)", () => {
    const { w, listeners } = fakeWindow();
    vi.stubGlobal("navigator", { serviceWorker: {} }); // controller absent
    applyVirtualOrigin(w);
    const l = vi.fn();
    (w.addEventListener as unknown as (t: string, f: Listener) => void)("message", l);
    expect(listeners.get("message")?.[0]).toBe(l); // original, not wrapped
  });

  it("zl:getVirtualOrigin is page-admissible", () => {
    expect(PAGE_MESSAGES.has("zl:getVirtualOrigin")).toBe(true);
    expect(PAGE_MESSAGES.has("zl:navHandle")).toBe(false);
  });

describe("applyVirtualOrigin (#132 source identity)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("re-labels ev.source to the shared contentWindow proxy for a cached child", () => {
    const { w, listeners } = fakeWindow();
    stubController();
    const child: Record<string, unknown> = {};
    Object.defineProperty(child, "__zlNativePM", {
      value: () => {},
      configurable: true,
    });
    const proto: Record<string, unknown> = {};
    Object.defineProperty(proto, "contentWindow", {
      get: () => child,
      configurable: true,
    });
    w.HTMLIFrameElement = { prototype: proto };
    w.postMessage = () => {};
    applyPostMessage(w);
    const proxy = (proto as Record<string, unknown>).contentWindow;
    expect(proxy).not.toBe(child);
    applyVirtualOrigin(w);
    const seen: unknown[] = [];
    (w.addEventListener as unknown as (t: unknown, l: (ev: unknown) => void) => void)(
      "message",
      (ev) => {
        seen.push((ev as { source: unknown }).source);
      },
    );
    const ev = { origin: "https://engine.example", source: child, data: "x" };
    for (const l of listeners.get("message") ?? []) l(ev);
    expect(seen[0]).toBe(proxy);
  });

  it("keeps the raw source for a sender the realm never read through contentWindow", () => {
    const { w, listeners } = fakeWindow();
    stubController();
    applyVirtualOrigin(w);
    const seen: unknown[] = [];
    (w.addEventListener as unknown as (t: unknown, l: (ev: unknown) => void) => void)(
      "message",
      (ev) => {
        seen.push((ev as { source: unknown }).source);
      },
    );
    const stranger = {};
    const ev = { origin: "https://engine.example", source: stranger, data: "x" };
    for (const l of listeners.get("message") ?? []) l(ev);
    expect(seen[0]).toBe(stranger);
  });

  it("keeps the raw source for self-originated events", () => {
    const { w, listeners } = fakeWindow();
    stubController();
    applyVirtualOrigin(w);
    const seen: unknown[] = [];
    (w.addEventListener as unknown as (t: unknown, l: (ev: unknown) => void) => void)(
      "message",
      (ev) => {
        seen.push((ev as { source: unknown }).source);
      },
    );
    const ev = { origin: "https://engine.example", source: w, data: "x" };
    for (const l of listeners.get("message") ?? []) l(ev);
    expect(seen[0]).toBe(w);
  });

  it("converges identity for a stashed frame child never read through contentWindow (#132 race)", () => {
    const { w, listeners } = fakeWindow();
    stubController();
    const child: Record<string, unknown> = { window: null };
    child.window = child;
    Object.defineProperty(child, "__zlNativePM", { value: () => {}, configurable: true });
    const proto: Record<string, unknown> = {};
    Object.defineProperty(proto, "contentWindow", {
      get: () => child,
      configurable: true,
    });
    w.HTMLIFrameElement = { prototype: proto };
    const frameEl = Object.create(proto) as Record<string, unknown>;
    w.document = {
      querySelectorAll: (sel: string) => (sel === "iframe,frame" ? [frameEl] : []),
    };
    w.postMessage = () => {};
    applyPostMessage(w); /* contentWindow shim + stash */
    applyVirtualOrigin(w);
    const seen: unknown[] = [];
    (w.addEventListener as unknown as (t: unknown, l: (ev: unknown) => void) => void)(
      "message",
      (ev) => {
        seen.push((ev as { source: unknown }).source);
      },
    );
    const ev = { origin: "https://engine.example", source: child, data: "x" };
    for (const l of listeners.get("message") ?? []) l(ev);
    expect(seen[0]).not.toBe(child); /* minted, not raw */
    const liveRead = frameEl.contentWindow;
    expect(seen[0]).toBe(liveRead); /* the strict listener next read matches */
  });
});
});

/* #472: the window message wrapper is keyed by (listener, capture) -
   a repeated add reuses the wrapper and removal hits the matching
   capture variant, not the newest one. */
describe("window message wrapper identity and capture-aware removal (#472)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reuses the wrapper on repeated adds and removes by capture variant", () => {
    const { w, listeners } = fakeWindow();
    stubController();
    applyVirtualOrigin(w);
    const add = w.addEventListener as unknown as (t: string, f: Listener, o?: unknown) => void;
    const rem = w.removeEventListener as unknown as (t: string, f: Listener, o?: unknown) => void;
    const l = (): unknown => undefined;
    add("message", l, false);
    const arr = () => (listeners.get("message") ?? []) as Listener[];
    const fB = arr()[0];
    add("message", l, false); /* reuse: the same wrapper function */
    expect(arr()[1]).toBe(fB);
    add("message", l, true); /* the capture variant is a distinct wrapper */
    const fC = arr()[2];
    expect(fC).not.toBe(fB);
    rem("message", l, false); /* drops one bubble wrapper */
    expect(arr()).toEqual([fB, fC]);
    rem("message", l, false);
    expect(arr()).toEqual([fC]); /* the old single-key map removed fC here */
    rem("message", l, true);
    expect(arr()).toEqual([]);
  });
});

/* #451: a cross-virtual-site child frame's messages arrive with the engine
   origin natively; challenge widgets keep a provider-direct script src, so
   they expect the sender's VIRTUAL origin. Same-virtual-site senders keep
   the engine origin (#132 follow-up). */
describe("applyVirtualOrigin (#451 ev.origin relabel for cross-virtual-site frames)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const setupFrame = (senderVo: string | null) => {
    const { w, listeners } = fakeWindow();
    stubController();
    const child: Record<string, unknown> = { window: null };
    child.window = child;
    Object.defineProperty(child, "__zlNativePM", { value: () => {}, configurable: true });
    if (senderVo !== null) Object.defineProperty(child, "__zlVO", { value: senderVo, configurable: true });
    const proto: Record<string, unknown> = {};
    Object.defineProperty(proto, "contentWindow", { get: () => child, configurable: true });
    w.HTMLIFrameElement = { prototype: proto };
    const frameEl = Object.create(proto) as Record<string, unknown>;
    w.document = {
      querySelectorAll: (sel: string) => (sel === "iframe,frame" ? [frameEl] : []),
    };
    w.postMessage = () => {};
    applyPostMessage(w);
    applyVirtualOrigin(w);
    Object.defineProperty(w, "__zlVO", { value: "https://site.example", configurable: true });
    return { w, listeners, child };
  };

  it("relabels ev.origin to the sender's virtual origin for a cross-virtual-site child frame", () => {
    const { w, listeners, child } = setupFrame("https://challenges.cloudflare.com");
    const seen: unknown[] = [];
    (w.addEventListener as unknown as (t: unknown, l: (ev: unknown) => void) => void)(
      "message",
      (ev) => seen.push(ev),
    );
    const ev = { origin: "https://engine.example", source: child, data: "x" };
    for (const l of listeners.get("message") ?? []) l(ev);
    expect((seen[0] as { origin: unknown }).origin).toBe("https://challenges.cloudflare.com");
  });

  it("keeps the engine origin for a same-virtual-site child frame (#132)", () => {
    const { w, listeners, child } = setupFrame("https://site.example");
    const seen: unknown[] = [];
    (w.addEventListener as unknown as (t: unknown, l: (ev: unknown) => void) => void)(
      "message",
      (ev) => seen.push(ev),
    );
    const ev = { origin: "https://engine.example", source: child, data: "x" };
    for (const l of listeners.get("message") ?? []) l(ev);
    expect((seen[0] as { origin: unknown }).origin).toBe("https://engine.example");
  });

  it("keeps the engine origin for a child frame without a marker", () => {
    const { w, listeners, child } = setupFrame(null);
    const seen: unknown[] = [];
    (w.addEventListener as unknown as (t: unknown, l: (ev: unknown) => void) => void)(
      "message",
      (ev) => seen.push(ev),
    );
    const ev = { origin: "https://engine.example", source: child, data: "x" };
    for (const l of listeners.get("message") ?? []) l(ev);
    expect((seen[0] as { origin: unknown }).origin).toBe("https://engine.example");
  });
});

describe("applyVirtualOrigin (#451 origin relabel does not need the frame in the DOM)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("relabels a cross-virtual-site sender's origin even when the sender is not a DOM frame (closed shadow root)", () => {
    const { w, listeners } = fakeWindow();
    stubController();
    applyVirtualOrigin(w);
    Object.defineProperty(w, "__zlVO", { value: "https://site.example", configurable: true });
    const seen: unknown[] = [];
    (w.addEventListener as unknown as (t: unknown, l: (ev: unknown) => void) => void)(
      "message",
      (ev) => seen.push(ev),
    );
    const ev = { origin: "https://engine.example", source: mkSender("https://challenges.cloudflare.com"), data: "x" };
    for (const l of listeners.get("message") ?? []) l(ev);
    expect((seen[0] as { origin: unknown }).origin).toBe("https://challenges.cloudflare.com");
  });
});
