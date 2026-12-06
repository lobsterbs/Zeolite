/* Issue #789: the docwrite sentinel hook (bootstrap/navguard.ts).
   A docwrite'd subframe realm whose native top is cross-origin cannot
   read top.currentResolve, so a runner that settles through it hangs
   forever. applyNavGuard's tail patches such a realm's
   Document.prototype.write/writeln to prepend a one-time __zlAnc
   prelude and to rewrite each inline or blob:/data: script body
   through the engine's /zl-rw/ route. These tests pin the unit
   contract: prelude-once, inline rewrite, blob/data substitution,
   native passthrough for http(s)/module/non-JS, and fail-closed on any
   XHR error. */

import { afterEach, describe, expect, it, vi } from "vitest";
import { applyNavGuard } from "../bootstrap/navguard";

const LOC = "https://engine.host/j/abc";
const ENGINE = "https://engine.host";
const RW = ENGINE + "/zl-rw/";

type XCall = { method: string; url: string; isAsync: unknown; body: string | null; headers: [string, string][] };

/* A fake sync XHR standing in for the page realm's native one: the
   hook's rwSync builds it from the global. The handler decides the
   response per call, so tests can simulate the /zl-rw/ sentinel
   rename, blob text, or a hard failure. */
function installXHR(handler: (c: XCall) => { status: number; text: string }): XCall[] {
  const calls: XCall[] = [];
  class FakeXHR {
    status = 0;
    responseText = "";
    private c: XCall | null = null;
    open(method: string, url: string, isAsync?: unknown): void {
      this.c = { method, url, isAsync, body: null, headers: [] };
      calls.push(this.c);
    }
    setRequestHeader(n: string, v: string): void {
      this.c?.headers.push([n, v]);
    }
    send(body: string | null): void {
      if (this.c) this.c.body = body;
      const r = handler(this.c as XCall);
      this.status = r.status;
      this.responseText = r.text;
    }
  }
  vi.stubGlobal("XMLHttpRequest", FakeXHR);
  return calls;
}

function makeDoc() {
  const written: string[] = [];
  const proto: Record<string, any> = {
    write(...args: string[]) {
      written.push(args.join(""));
    },
    writeln(...args: string[]) {
      written.push(args.join("") + "\n");
    },
  };
  return { proto, written };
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

/* The simulated sentinel route: renames bare top. reads exactly the
   way the wasm rewriteGlobalsSentinel does. */
const sentinel = (js: string): string => js.replace(/\btop\./g, "__zlAnc.");

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("docwrite sentinel hook (#789)", () => {
  it("leaves a top-level realm's write native (no prelude, no XHR)", () => {
    const calls = installXHR(() => ({ status: 200, text: "" }));
    const { w, doc } = makeWin(false);
    applyNavGuard(w, LOC, ENGINE);
    const chunk = "<p>hi</p><script>top.currentResolve(1)</script>";
    doc.proto.write(chunk);
    expect(doc.written).toEqual([chunk]);
    expect(calls).toHaveLength(0);
  });

  it("prepends the __zlAnc prelude once per realm and rewrites inline scripts via /zl-rw/", () => {
    const calls = installXHR((c) =>
      c.method === "POST" && c.url === RW ? { status: 200, text: sentinel(String(c.body)) } : { status: 404, text: "" },
    );
    const { w, doc } = makeWin(true);
    applyNavGuard(w, LOC, ENGINE);
    doc.proto.write("<html><script>window.onerror = top.currentReject;</script></html>");
    expect(doc.written[0].startsWith("<script>try{window.__zlAnc")).toBe(true);
    expect(doc.written[0]).toContain("__zlAnc.currentReject");
    const post = calls.find((c) => c.method === "POST");
    expect(post).toBeTruthy();
    expect(post!.url).toBe(RW);
    expect(post!.isAsync).toBe(false);
    expect(post!.body).toBe("window.onerror = top.currentReject;");
    expect(post!.headers).toContainEqual(["Content-Type", "text/plain; charset=utf-8"]);
    /* second write in the same realm: no prelude again, still rewritten */
    doc.proto.write("<script>top.currentResolve(results)</script>");
    expect(doc.written[1].startsWith("<script>try{window.__zlAnc")).toBe(false);
    expect(doc.written[1]).toContain("__zlAnc.currentResolve(results)");
    expect(doc.written[1]).not.toContain("top.currentResolve");
  });

  it("substitutes a blob: src script with the rewritten inline body", () => {
    const calls = installXHR((c) => {
      if (c.method === "GET" && c.url.startsWith("blob:")) return { status: 200, text: "var r = top.result;" };
      if (c.method === "POST" && c.url === RW) return { status: 200, text: sentinel(String(c.body)) };
      return { status: 404, text: "" };
    });
    const { w, doc } = makeWin(true);
    applyNavGuard(w, LOC, ENGINE);
    doc.proto.write('<script src="blob:https://engine.host/u-1"></script>');
    const out = doc.written[0];
    expect(calls.some((c) => c.method === "GET" && c.url === "blob:https://engine.host/u-1")).toBe(true);
    expect(out).toContain("<script>var r = __zlAnc.result;</script>");
    expect(out).not.toContain("blob:");
  });

  it("reads data: src scripts through the same sync GET path", () => {
    const calls = installXHR((c) => {
      if (c.method === "GET" && c.url.startsWith("data:")) return { status: 200, text: "top.x()" };
      if (c.method === "POST" && c.url === RW) return { status: 200, text: sentinel(String(c.body)) };
      return { status: 404, text: "" };
    });
    const { w, doc } = makeWin(true);
    applyNavGuard(w, LOC, ENGINE);
    doc.proto.write('<script src="data:text/javascript,top.x()"></script>');
    expect(doc.written[0]).toContain("<script>__zlAnc.x()</script>");
  });

  it("leaves http(s) srcs, module scripts and non-JS types native", () => {
    const calls = installXHR(() => ({ status: 200, text: "RENAMED" }));
    const { w, doc } = makeWin(true);
    applyNavGuard(w, LOC, ENGINE);
    const chunk =
      '<script src="https://real.site/x.js"></script>' +
      '<script type="module">import x from "y"; top.z()</script>' +
      '<script type="application/json">{"top": 1}</script>';
    doc.proto.write(chunk);
    const out = doc.written[0];
    expect(out).toContain('src="https://real.site/x.js"');
    expect(out).toContain('type="module"');
    expect(out).toContain("top.z()");
    expect(out).toContain("application/json");
    expect(out).not.toContain("RENAMED");
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("escapes </script inside the rewritten body", () => {
    installXHR((c) =>
      c.method === "POST" ? { status: 200, text: sentinel('var s = "</script>"; top.q()') } : { status: 404, text: "" },
    );
    const { w, doc } = makeWin(true);
    applyNavGuard(w, LOC, ENGINE);
    doc.proto.write("<script>var s = 1;</script>");
    const out = doc.written[0];
    expect(out).toContain("<" + "\\" + "/script>");
    expect(out).toContain("__zlAnc.q()");
  });

  it("fails closed: a throwing XHR serves the original chunk", () => {
    vi.stubGlobal("XMLHttpRequest", class {
      open(): void {
        throw new Error("blocked");
      }
    });
    const { w, doc } = makeWin(true);
    applyNavGuard(w, LOC, ENGINE);
    const chunk = "<script>top.currentResolve(1)</script>";
    doc.proto.write(chunk);
    /* prelude still lands (it needs no XHR), the script body stays raw */
    expect(doc.written[0].startsWith("<script>try{window.__zlAnc")).toBe(true);
    expect(doc.written[0]).toContain(chunk);
  });

  it("fails closed: a non-200 /zl-rw/ answer serves the original chunk", () => {
    installXHR(() => ({ status: 502, text: "boom" }));
    const { w, doc } = makeWin(true);
    applyNavGuard(w, LOC, ENGINE);
    const chunk = "<script>top.currentResolve(1)</script>";
    doc.proto.write(chunk);
    expect(doc.written[0]).toContain(chunk);
  });

  it("a twice-guarded realm is patched once", () => {
    const calls = installXHR((c) =>
      c.method === "POST" ? { status: 200, text: sentinel(String(c.body)) } : { status: 404, text: "" },
    );
    const { w, doc } = makeWin(true);
    applyNavGuard(w, LOC, ENGINE);
    applyNavGuard(w, LOC, ENGINE);
    doc.proto.write("<script>top.a()</script>");
    expect(doc.written).toHaveLength(1);
    expect(doc.written[0].startsWith("<script>try{window.__zlAnc")).toBe(true);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("prelude walks via the p.document probe, not location.origin (#789 gen-4)", () => {
    installXHR(() => ({ status: 200, text: "" }));
    const { w, doc } = makeWin(true);
    applyNavGuard(w, LOC, ENGINE);
    doc.proto.write("<p>x</p>");
    const pre = doc.written[0];
    expect(pre).toContain("void p.document");
    expect(pre).not.toContain("location.origin");
  });

  it("emitted prelude script body parses (#789 gen-4 fixup)", () => {
    installXHR(() => ({ status: 200, text: "" }));
    const { w, doc } = makeWin(true);
    applyNavGuard(w, LOC, ENGINE);
    doc.proto.write("<p>x</p>");
    const m = /^<script>([\s\S]*?)<\/script>/.exec(doc.written[0]);
    expect(m).toBeTruthy();
    expect(() => new Function(m![1])).not.toThrow();
  });

  it("non-script chunks pass through without any XHR", () => {
    const calls = installXHR(() => ({ status: 200, text: "RENAMED" }));
    const { w, doc } = makeWin(true);
    applyNavGuard(w, LOC, ENGINE);
    doc.proto.write("<p>plain</p>");
    expect(doc.written).toHaveLength(1);
    expect(doc.written[0].endsWith("<p>plain</p>")).toBe(true);
    expect(calls).toHaveLength(0);
  });
});
describe("child-arming chain (#789 follow-up)", () => {
  /* An iframe element prototype carrying contentWindow/contentDocument
     getters bound to a child realm: the shape the hook wraps. */
  function iframeProtoFor(childWin: Record<string, any>) {
    const proto: Record<string, any> = {};
    Object.defineProperty(proto, "contentWindow", {
      configurable: true,
      enumerable: true,
      get() {
        return childWin;
      },
    });
    Object.defineProperty(proto, "contentDocument", {
      configurable: true,
      enumerable: true,
      get() {
        return childWin.__doc;
      },
    });
    return proto;
  }

  function link(parentWin: Record<string, any>, child: { w: Record<string, any>; doc: any }, childIfrProto: Record<string, any>) {
    child.w.__doc = child.doc;
    child.w.HTMLIFrameElement = { prototype: childIfrProto };
    const proto = iframeProtoFor(child.w);
    parentWin.HTMLIFrameElement = { prototype: proto };
    const el = Object.create(proto) as Record<string, any>;
    el.addEventListener = () => {};
    return el;
  }

  it("a contentWindow read arms the child realm write hook", () => {
    const calls = installXHR((c) =>
      c.method === "POST" && c.url === RW ? { status: 200, text: sentinel(String(c.body)) } : { status: 404, text: "" },
    );
    const parent = makeWin(true);
    const child = makeWin(true);
    const el = link(parent.w, child, iframeProtoFor(child.w));
    applyNavGuard(parent.w, LOC, ENGINE);
    expect(el.contentWindow).toBe(child.w);
    child.doc.proto.write("<script>top.a()</script>");
    expect(child.doc.written[0].startsWith("<script>try{window.__zlAnc")).toBe(true);
    expect(child.doc.written[0]).toContain("__zlAnc.a()");
    expect(calls.some((c) => c.method === "POST" && c.url === RW)).toBe(true);
  });

  it("arms a grandchild even when the child applyNavGuard re-entry bails early", () => {
    installXHR((c) =>
      c.method === "POST" && c.url === RW ? { status: 200, text: sentinel(String(c.body)) } : { status: 404, text: "" },
    );
    const parent = makeWin(true);
    const child = makeWin(true);
    /* simulate the live failure: the child full guard re-entry throws
       before its own iframe getter hooks install */
    Object.defineProperty(child.w, "HTMLFormElement", {
      configurable: true,
      get() {
        throw new Error("simulated early bail");
      },
    });
    const grand = makeWin(true);
    grand.w.__doc = grand.doc;
    const el1 = link(parent.w, child, iframeProtoFor(grand.w));
    applyNavGuard(parent.w, LOC, ENGINE);
    el1.contentWindow; /* arms the child via armRwRealm before the bail */
    const el2 = Object.create(child.w.HTMLIFrameElement.prototype) as Record<string, any>;
    el2.addEventListener = () => {};
    el2.contentDocument; /* arms the grandchild via armRwRealm own hooks */
    grand.doc.proto.write("<script>top.deep()</script>");
    expect(grand.doc.written[0].startsWith("<script>try{window.__zlAnc")).toBe(true);
    expect(grand.doc.written[0]).toContain("__zlAnc.deep()");
  });

  it("repeated getter reads arm a realm once", () => {
    const calls = installXHR((c) =>
      c.method === "POST" && c.url === RW ? { status: 200, text: sentinel(String(c.body)) } : { status: 404, text: "" },
    );
    const parent = makeWin(true);
    const child = makeWin(true);
    const el = link(parent.w, child, iframeProtoFor(child.w));
    applyNavGuard(parent.w, LOC, ENGINE);
    el.contentWindow;
    el.contentDocument;
    el.contentWindow;
    child.doc.proto.write("<script>top.once()</script>");
    child.doc.proto.write("<script>top.twice()</script>");
    expect(child.doc.written[0].startsWith("<script>try{window.__zlAnc")).toBe(true);
    expect(child.doc.written[1].startsWith("<script>try{window.__zlAnc")).toBe(false);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(2);
  });
});


describe("proxy-shaped contentWindow (#789 gen 3)", () => {
  /* The #132 postMessage shim replaces an iframe contentWindow with a
     proxy whose get trap hides interface constructors: .Document reads
     back undefined. It still forwards .document, whose defaultView is
     the raw child window. These tests pin that arming resolves the raw
     window both when the getter prefers contentDocument.defaultView
     and when a proxy object itself reaches armRwRealm. */
  function proxyFor(childWin: Record<string, any>): Record<string, any> {
    return { document: { defaultView: childWin } };
  }
  function protoWith(contentWindow: () => any, contentDocument: () => any) {
    const proto: Record<string, any> = {};
    Object.defineProperty(proto, "contentWindow", { configurable: true, enumerable: true, get: contentWindow });
    Object.defineProperty(proto, "contentDocument", { configurable: true, enumerable: true, get: contentDocument });
    return proto;
  }
  const rwHandler = (c: XCall) =>
    c.method === "POST" && c.url === RW ? { status: 200, text: sentinel(String(c.body)) } : { status: 404, text: "" };

  it("arms via contentDocument.defaultView when contentWindow is a constructor-hiding proxy", () => {
    installXHR(rwHandler);
    const parent = makeWin(true);
    const child = makeWin(true);
    child.w.__doc = child.doc;
    (child.doc as Record<string, any>).defaultView = child.w;
    const proxy = proxyFor(child.w);
    expect(proxy.Document).toBeUndefined();
    const proto = protoWith(() => proxy, () => child.doc);
    parent.w.HTMLIFrameElement = { prototype: proto };
    child.w.HTMLIFrameElement = { prototype: protoWith(() => null, () => null) };
    const el = Object.create(proto) as Record<string, any>;
    el.addEventListener = () => {};
    applyNavGuard(parent.w, LOC, ENGINE);
    expect(el.contentWindow).toBe(proxy);
    child.doc.proto.write("<script>top.x()</script>");
    expect(child.doc.written[0].startsWith("<script>try{window.__zlAnc")).toBe(true);
    expect(child.doc.written[0]).toContain("__zlAnc.x()");
  });

  it("unwraps a proxy reaching armRwRealm through .document.defaultView when contentDocument is null", () => {
    installXHR(rwHandler);
    const parent = makeWin(true);
    const child = makeWin(true);
    child.w.__doc = child.doc;
    const proxy = proxyFor(child.w);
    const proto = protoWith(() => proxy, () => null);
    parent.w.HTMLIFrameElement = { prototype: proto };
    child.w.HTMLIFrameElement = { prototype: protoWith(() => null, () => null) };
    const el = Object.create(proto) as Record<string, any>;
    el.addEventListener = () => {};
    applyNavGuard(parent.w, LOC, ENGINE);
    el.contentWindow; /* proxy reaches armRwRealm; the unwrap must kick in */
    child.doc.proto.write("<script>top.y()</script>");
    expect(child.doc.written[0]).toContain("__zlAnc.y()");
  });

  it("a contentDocument read arms the child synchronously before a same-task write", () => {
    installXHR(rwHandler);
    const parent = makeWin(true);
    const child = makeWin(true);
    child.w.__doc = child.doc;
    (child.doc as Record<string, any>).defaultView = child.w;
    const proto = protoWith(() => proxyFor(child.w), () => child.doc);
    parent.w.HTMLIFrameElement = { prototype: proto };
    child.w.HTMLIFrameElement = { prototype: protoWith(() => null, () => null) };
    const el = Object.create(proto) as Record<string, any>;
    el.addEventListener = () => {};
    applyNavGuard(parent.w, LOC, ENGINE);
    el.contentDocument; /* the magic-frame read pattern */
    child.doc.proto.write("<script>top.race()</script>");
    expect(child.doc.written[0]).toContain("__zlAnc.race()");
  });
});
