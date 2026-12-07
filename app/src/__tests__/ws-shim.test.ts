import { afterEach, describe, expect, it, vi } from "vitest";
import { applyWs } from "../bootstrap/ws";

/* #61: the controller seam is mocked so a bridge-initiated abnormal
   close can be driven through the port without a real SW. */
const ctlState = vi.hoisted(() => ({
  ctl: null as { postMessage(msg: unknown, transfer?: unknown[]): void } | null,
}));
vi.mock("../bootstrap/siteid", () => ({ swc: () => ctlState.ctl }));

/* The page WebSocket shim (#54 parity): a shim instance must be
   instanceof the real constructor (prototype parity), raw on-handler
   assignment must stay a plain own property, and with no controller
   the shim must fail closed the way a dead endpoint would. The
   queued close event needs a CloseEvent global, stubbed here so the
   row does not depend on the Node vintage. */

class FakeCloseEvent extends Event {
  code: number;
  wasClean: boolean;
  constructor(type: string, init?: { code?: number; wasClean?: boolean }) {
    super(type);
    this.code = init?.code ?? 0;
    this.wasClean = init?.wasClean ?? false;
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  ctlState.ctl = null;
});

/* Port messages and timer ticks come from separate task sources, so a
   fixed number of ticks can observe the shim before a posted message
   lands; poll the observable instead. Bound is generous, not load-
   sensitive, and a miss still fails the pending assertion. */
const tick = () => new Promise((r) => setTimeout(r, 0));
async function settle(cond: () => boolean) {
  for (let i = 0; !cond() && i < 200; i++) await tick();
}

describe("page WebSocket shim (#54 parity)", () => {
  it("adopts the real prototype and keeps on-handlers plain own props", async () => {
    const Real = globalThis.WebSocket;
    if (!Real) return; /* no WebSocket global in this realm: nothing to wrap */
    vi.stubGlobal("CloseEvent", FakeCloseEvent);
    const w: Record<string, unknown> = { WebSocket: Real };
    applyWs(w);
    const WS = w.WebSocket as new (u: string) => WebSocket;
    expect(WS).not.toBe(Real);
    const es = new WS("wss://relay.example/ws") as unknown as Record<string, unknown>;
    expect(es instanceof Real).toBe(true);
    expect(es instanceof WS).toBe(true);
    const h = () => undefined;
    es.onopen = h;
    expect(es.onopen).toBe(h); /* plain data, not a brand-checked accessor */
    await new Promise((r) => setTimeout(r, 0)); /* let the no-controller fail-closed fire contained */
  });

  it("reads extensions without the brand-check throw", async () => {
    const Real = globalThis.WebSocket;
    if (!Real) return;
    vi.stubGlobal("CloseEvent", FakeCloseEvent);
    const w: Record<string, unknown> = { WebSocket: Real };
    applyWs(w);
    const es = new (w.WebSocket as new (u: string) => WebSocket)("wss://relay.example/ws");
    expect(es.extensions).toBe("");
    await new Promise((r) => setTimeout(r, 0));
  });
});

describe("page WebSocket shim abnormal close (#61)", () => {
  it("delivers a bridge-initiated 1006 close in native order", async () => {
    const Real = globalThis.WebSocket;
    if (!Real) return; /* no WebSocket global in this realm */
    vi.stubGlobal("CloseEvent", FakeCloseEvent);
    let port2: MessagePort | null = null;
    ctlState.ctl = {
      postMessage(_msg: unknown, transfer?: unknown[]) {
        port2 = (transfer?.[0] as MessagePort) ?? null;
      },
    };
    const w: Record<string, unknown> = { WebSocket: Real };
    applyWs(w);
    const WS = w.WebSocket as new (u: string) => WebSocket;
    const es = new WS("wss://relay.example/ws");
    const order: string[] = [];
    let seen: { code: number; wasClean: boolean } | null = null;
    es.onopen = () => order.push("open");
    es.onclose = (ev: CloseEvent) => {
      order.push("close");
      seen = { code: ev.code, wasClean: ev.wasClean };
    };
    /* the closure assignment is invisible to control-flow analysis */
    const port = port2 as MessagePort | null;
    port?.postMessage({ ev: "open", protocol: "chat" });
    port?.postMessage({ ev: "close", code: 1006, clean: false });
    await settle(() => es.readyState === 3); /* let port delivery flush */
    await tick(); /* let queued events flush */
    expect(order).toEqual(["open", "close"]);
    expect(es.readyState).toBe(3);
    expect(seen).toEqual({ code: 1006, wasClean: false });
  });
});

describe("page WebSocket shim control-reply failure (#755 residual)", () => {
  it("fails the socket error+1006 when the port answers a non-ev control reply", async () => {
    const Real = globalThis.WebSocket;
    if (!Real) return; /* no WebSocket global in this realm */
    vi.stubGlobal("CloseEvent", FakeCloseEvent);
    let port2: MessagePort | null = null;
    ctlState.ctl = {
      postMessage(_msg: unknown, transfer?: unknown[]) {
        port2 = (transfer?.[0] as MessagePort) ?? null;
      },
    };
    const w: Record<string, unknown> = { WebSocket: Real };
    applyWs(w);
    const WS = w.WebSocket as new (u: string) => WebSocket;
    const es = new WS("wss://relay.example/ws");
    const order: string[] = [];
    let seen: { code: number; wasClean: boolean } | null = null;
    es.onerror = () => order.push("error");
    es.onclose = (ev: CloseEvent) => {
      order.push("close");
      seen = { code: ev.code, wasClean: ev.wasClean };
    };
    const port = port2 as MessagePort | null;
    /* the control plane's top-level catch answers an unexpected
       zl:wsOpen handler throw with {ok:false} on the bridge port */
    port?.postMessage({ ok: false, error: "control handler failed" });
    await settle(() => es.readyState === 3);
    await tick();
    expect(order).toEqual(["error", "close"]);
    expect(seen).toEqual({ code: 1006, wasClean: false });
  });
});

describe("page WebSocket shim send and close states (#460/#461)", () => {
  it("throws when connecting, sends when open, and discards sends after close", async () => {
    const Real = globalThis.WebSocket;
    if (!Real) return; /* no WebSocket global in this realm */
    vi.stubGlobal("CloseEvent", FakeCloseEvent);
    let port2: MessagePort | null = null;
    ctlState.ctl = {
      postMessage(_msg: unknown, transfer?: unknown[]) {
        port2 = (transfer?.[0] as MessagePort) ?? null;
      },
    };
    const w: Record<string, unknown> = { WebSocket: Real };
    applyWs(w);
    const WS = w.WebSocket as new (u: string) => WebSocket;
    const es = new WS("wss://relay.example/ws");
    expect(es.readyState).toBe(0);
    expect(es.bufferedAmount).toBe(0);
    expect(() => es.send("a")).toThrowError(expect.objectContaining({ name: "InvalidStateError" }));
    const port = port2 as MessagePort | null;
    port?.postMessage({ ev: "open", protocol: "chat" });
    await settle(() => es.readyState === 1); /* port delivery */
    expect(es.readyState).toBe(1);
    es.send("open");
    es.close();
    expect(es.readyState).toBe(2);
    const beforeCloseSend = es.bufferedAmount;
    expect(() => es.send("é")).not.toThrow();
    expect(es.bufferedAmount).toBe(beforeCloseSend + 2);
    port?.postMessage({ ev: "close", code: 1000, clean: true });
    await settle(() => es.readyState === 3);
    expect(es.readyState).toBe(3);
    const beforeClosedSend = es.bufferedAmount;
    expect(() => es.send("é")).not.toThrow();
    expect(es.bufferedAmount).toBe(beforeClosedSend + 2);
  });

  it("counts bytes queued through the port and drains only after bridge acknowledgement (#462)", async () => {
    const Real = globalThis.WebSocket;
    if (!Real) return;
    vi.stubGlobal("CloseEvent", FakeCloseEvent);
    let port!: MessagePort;
    ctlState.ctl = { postMessage(_m: unknown, transfer?: unknown[]) { port = transfer![0] as MessagePort; } };
    const w: Record<string, unknown> = { WebSocket: Real };
    applyWs(w);
    const WS = w.WebSocket as new (u: string) => WebSocket;
    const ws = new WS("wss://relay.example/ws");
    port.postMessage({ ev: "open", protocol: "chat" });
    await settle(() => ws.readyState === 1);
    ws.send("é");
    expect(ws.bufferedAmount).toBe(2);
    ws.send(new Uint8Array([1, 2, 3]));
    expect(ws.bufferedAmount).toBe(5);
    ws.send(new Blob(["ab"]));
    expect(ws.bufferedAmount).toBe(7);
    port.postMessage({ ev: "drain", bytes: 2 });
    await settle(() => ws.bufferedAmount === 5);
    expect(ws.bufferedAmount).toBe(5);
    port.postMessage({ ev: "drain", bytes: 5 });
    await settle(() => ws.bufferedAmount === 0);
    expect(ws.bufferedAmount).toBe(0);
    port.postMessage({ ev: "drain", bytes: 500 });
    await new Promise((r) => setTimeout(r, 0));
    expect(ws.bufferedAmount).toBe(0); /* never underflows: late ack keeps 0 either way */
  });

  it("posts converted close arguments to the bridge", async () => {
    const Real = globalThis.WebSocket;
    if (!Real) return;
    let port!: MessagePort;
    ctlState.ctl = { postMessage(_m: unknown, transfers?: unknown[]) { port = transfers![0] as MessagePort; } };
    const w: Record<string, unknown> = { WebSocket: Real };
    applyWs(w);
    const WS = w.WebSocket as new (u: string) => WebSocket;
    const ws = new WS("wss://relay.example/ws");
    const received = new Promise<unknown>(resolve => { port.onmessage = e => resolve(e.data); });
    ws.close("1000" as unknown as number, { toString: () => "bye" } as unknown as string);
    expect(await received).toEqual({ op: "close", code: 1000, reason: "bye" });
  });

  it("rejects invalid close codes and overlong UTF-8 reasons before changing state", () => {
    const Real = globalThis.WebSocket;
    if (!Real) return;
    ctlState.ctl = { postMessage() {} };
    const w: Record<string, unknown> = { WebSocket: Real };
    applyWs(w);
    const WS = w.WebSocket as new (u: string) => WebSocket;
    const es = new WS("wss://relay.example/ws");
    for (const code of [1001, 2999, 5000]) {
      expect(() => es.close(code)).toThrowError(expect.objectContaining({ name: "InvalidAccessError" }));
      expect(es.readyState).toBe(0);
    }
    expect(() => es.close(1000, "é".repeat(62))).toThrowError(expect.objectContaining({ name: "SyntaxError" }));
    expect(es.readyState).toBe(0);
    expect(() => es.close(3000, "a".repeat(123))).not.toThrow();
    expect(es.readyState).toBe(2);
    expect(() => es.close(1001)).toThrowError(expect.objectContaining({ name: "InvalidAccessError" }));
  });
});

describe("page WebSocket shim relative URLs (#279)", () => {
  it("resolves relative references against the page base (#279)", () => {
    const Real = globalThis.WebSocket;
    if (!Real) return;
    vi.stubGlobal("CloseEvent", FakeCloseEvent);
    const posted: unknown[] = [];
    ctlState.ctl = { postMessage(msg: unknown) { posted.push(msg); } };
    const w: Record<string, unknown> = {
      WebSocket: Real,
      document: { baseURI: "https://engine.example/app/dir/page.html" },
      location: { href: "https://engine.example/app/dir/page.html" },
    };
    applyWs(w);
    const WS = w.WebSocket as new (u: string) => WebSocket;
    const urlOf = (i: number) => (posted[i] as { url: string }).url;
    /* root-relative: the engine origin, the path the page named */
    const root = new WS("/socket");
    expect(urlOf(0)).toBe("wss://engine.example/socket");
    expect(root.url).toBe("wss://engine.example/socket");
    /* path-relative: resolved against the base directory */
    new WS("api/ws");
    expect(urlOf(1)).toBe("wss://engine.example/app/dir/api/ws");
    /* query-bearing */
    new WS("/socket?rooms=2");
    expect(urlOf(2)).toBe("wss://engine.example/socket?rooms=2");
    /* absolute ws/wss keep current behavior */
    new WS("wss://relay.example/ws");
    expect(urlOf(3)).toBe("wss://relay.example/ws");
  });

  it("upgrades explicit http(s) schemes to ws(s) like the Chromium constructor (#546)", () => {
    const Real = globalThis.WebSocket;
    if (!Real) return;
    vi.stubGlobal("CloseEvent", FakeCloseEvent);
    const posted: unknown[] = [];
    ctlState.ctl = { postMessage(msg: unknown) { posted.push(msg); } };
    const w: Record<string, unknown> = {
      WebSocket: Real,
      document: { baseURI: "https://engine.example/page.html" },
    };
    applyWs(w);
    const WS = w.WebSocket as new (u: string) => WebSocket;
    /* #546 differential: Chromium constructs ws:// from an http:
       argument (WHATWG constructor mapping), so the old #364
       explicit throw was a divergence, not parity. */
    const cases = [
      ["http://engine.example/socket", "ws://engine.example/socket"],
      ["https://engine.example/socket", "wss://engine.example/socket"],
      ["HTTP://engine.example/socket", "ws://engine.example/socket"],
    ] as const;
    for (const [written, resolved] of cases) {
      const s = new WS(written);
      expect(s.url).toBe(resolved);
      expect((posted[posted.length - 1] as { url: string }).url).toBe(resolved);
    }
  });

  it("rejects fragments and non-web schemes like the native constructor", () => {
    const Real = globalThis.WebSocket;
    if (!Real) return;
    vi.stubGlobal("CloseEvent", FakeCloseEvent);
    ctlState.ctl = { postMessage() { /* unused */ } };
    const w: Record<string, unknown> = {
      WebSocket: Real,
      document: { baseURI: "https://engine.example/page.html" },
    };
    applyWs(w);
    const WS = w.WebSocket as new (u: string) => WebSocket;
    for (const bad of ["/socket#frag", "wss://relay.example/ws#f"]) {
      let err: unknown = null;
      try {
        new WS(bad);
      } catch (e) {
        err = e;
      }
      expect((err as DOMException).name).toBe("SyntaxError");
    }
    /* non-web schemes fall through to the native constructor and
       are refused exactly like it (#546: delegation - the unit
       env's own WebSocket decides the throw) */
    let shimErr: unknown = null;
    let realErr: unknown = null;
    try {
      new WS("ftp://example.com/x");
    } catch (e) {
      shimErr = e;
    }
    try {
      new Real("ftp://example.com/x");
    } catch (e) {
      realErr = e;
    }
    expect(!!shimErr).toBe(!!realErr);
    if (realErr)
      expect((shimErr as DOMException).name).toBe((realErr as DOMException).name);
  });
});

/* #546: the url property is the URL the constructor resolved,
   serialized per the native rules - base resolution, the scheme-less
   http(s)->ws(s) switch, explicit ws/wss kept, fragments refused. The
   shim tests run without a DOM: the fake realm supplies baseURI and
   the controller seam is mocked like the #279 cases above. */
describe("page WebSocket shim url parity (#546)", () => {
  const mkEnv = (base: string) => {
    const Real = globalThis.WebSocket;
    if (!Real) return null;
    vi.stubGlobal("CloseEvent", FakeCloseEvent);
    const posted: unknown[] = [];
    ctlState.ctl = { postMessage(msg: unknown) { posted.push(msg); } };
    const w: Record<string, unknown> = {
      WebSocket: Real,
      document: { baseURI: base },
      location: { href: base },
    };
    applyWs(w);
    const WS = w.WebSocket as new (u: string) => WebSocket;
    return { WS, posted };
  };

  it("serializes the constructor-resolved URL for relative and absolute inputs", () => {
    const env = mkEnv("https://engine.example/dir/page.html");
    if (!env) return;
    const root = new env.WS("/socket");
    expect(root.url).toBe("wss://engine.example/socket");
    expect((env.posted[0] as { url: string }).url).toBe("wss://engine.example/socket");
    const rel = new env.WS("api/ws");
    expect(rel.url).toBe("wss://engine.example/dir/api/ws");
    /* explicit ws/wss are kept exactly as written (no re-scheme) */
    const plain = new env.WS("ws://relay.example/chat");
    expect(plain.url).toBe("ws://relay.example/chat");
    const tls = new env.WS("wss://relay.example/chat");
    expect(tls.url).toBe("wss://relay.example/chat");
  });

  it("maps scheme-less references off http and https bases (http->ws, https->wss)", () => {
    const onHttp = mkEnv("http://engine.example/page.html");
    if (!onHttp) return;
    expect(new onHttp.WS("/s").url).toBe("ws://engine.example/s");
    const onHttps = mkEnv("https://engine.example/page.html");
    if (!onHttps) return;
    expect(new onHttps.WS("/s").url).toBe("wss://engine.example/s");
  });

  it("refuses fragments, so the serialized url can never carry one", () => {
    const env = mkEnv("https://engine.example/page.html");
    if (!env) return;
    for (const bad of ["/socket#frag", "wss://relay.example/ws#f"]) {
      let err: unknown = null;
      try {
        new env.WS(bad);
      } catch (e) {
        err = e;
      }
      expect((err as DOMException).name).toBe("SyntaxError");
    }
  });

  it("never re-mints the page URL: the property and the bridge message agree verbatim", () => {
    const env = mkEnv("https://engine.example/dir/page.html");
    if (!env) return;
    /* A cross-origin ws literal stays the page's own string (no route,
       no re-encoding, no destination swap on the page surface). */
    const abs = new env.WS("wss://relay.example/ws");
    expect(abs.url).toBe("wss://relay.example/ws");
    expect((env.posted.at(-1) as { url: string }).url).toBe("wss://relay.example/ws");
    /* For a relative reference the only engine-origin string on the
       property is the base the page itself lives on, resolved - the
       SW decodes the destination from its own virtual context. */
    const rel = new env.WS("/socket");
    expect(rel.url).toBe("wss://engine.example/socket");
    expect((env.posted.at(-1) as { url: string }).url).toBe(rel.url);
  });
});

/* #493: native BufferSource conversion rejects SharedArrayBuffer-backed
   views before the state check. The shim must throw TypeError for them
   without posting to the bridge or counting bufferedAmount, and must
   keep accepting unshared buffers/views on any socket state. */
describe("page WebSocket shim shared-backed views (#493)", () => {
  it("rejects SAB-backed views without posting or counting; unshared payloads flow", async () => {
    const Real = globalThis.WebSocket;
    if (!Real) return; /* no WebSocket global in this realm */
    vi.stubGlobal("CloseEvent", FakeCloseEvent);
    let port2: MessagePort | null = null;
    ctlState.ctl = {
      postMessage(_msg: unknown, transfer?: unknown[]) {
        port2 = (transfer?.[0] as MessagePort) ?? null;
      },
    };
    const w: Record<string, unknown> = { WebSocket: Real };
    applyWs(w);
    const WS = w.WebSocket as new (u: string) => WebSocket;
    const es = new WS("wss://relay.example/ws");
    const port = port2 as MessagePort | null;
    const posted: unknown[] = [];
    if (port) port.onmessage = (ev: MessageEvent) => {
      posted.push(ev.data);
    };
    /* CONNECTING: the shared view throws and never counts */
    expect(() => es.send(new Uint8Array(new SharedArrayBuffer(4)))).toThrow(TypeError);
    expect((es as unknown as { bufferedAmount: number }).bufferedAmount).toBe(0);
    expect(() => es.send("queued")).toThrow(DOMException);
    expect(es.bufferedAmount).toBe(0);
    port?.postMessage({ ev: "open", protocol: "chat" });
    await settle(() => (es as WebSocket).readyState === 1);
    /* OPEN: shared views still throw, unshared payloads still post */
    expect(() => es.send(new Uint8Array(new SharedArrayBuffer(4)))).toThrow(TypeError);
    expect(() => es.send(new DataView(new SharedArrayBuffer(8)))).toThrow(TypeError);
    es.send("text");
    es.send(new ArrayBuffer(4));
    es.send(new Uint8Array(new ArrayBuffer(4)));
    await settle(() => posted.filter((m) => (m as { op?: string })?.op === "send").length === 3);
    const sends = posted.filter((m) => (m as { op?: string })?.op === "send");
    expect(sends).toHaveLength(3);
  });

  it("throws TypeError over InvalidStateError on a closing socket (native order)", async () => {
    const Real = globalThis.WebSocket;
    if (!Real) return; /* no WebSocket global in this realm */
    vi.stubGlobal("CloseEvent", FakeCloseEvent);
    let port2: MessagePort | null = null;
    ctlState.ctl = {
      postMessage(_msg: unknown, transfer?: unknown[]) {
        port2 = (transfer?.[0] as MessagePort) ?? null;
      },
    };
    const w: Record<string, unknown> = { WebSocket: Real };
    applyWs(w);
    const WS = w.WebSocket as new (u: string) => WebSocket;
    const es = new WS("wss://relay.example/ws");
    const port = port2 as MessagePort | null;
    port?.postMessage({ ev: "open", protocol: "chat" });
    await settle(() => (es as WebSocket).readyState === 1);
    (es as WebSocket).close();
    let err: unknown = null;
    try {
      es.send(new Uint8Array(new SharedArrayBuffer(4)));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(TypeError); /* conversion beats the state check */
  });
});
