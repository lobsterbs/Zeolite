

import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyNavGuard } from "../bootstrap/navguard";

const LOC = "https://engine.host/j/abc";
const ENGINE = "https://engine.host";
const RW = ENGINE + "/zl-rw/";

type XCall = { method: string; url: string; isAsync: unknown; body: string | null; headers: [string, string][] };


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

describe("docwrite prelude installs __zl (#840)", () => {
  /* #840: prelude must define __zl for renamed location reads. */
  function preludeBody(): string {
    installXHR(() => ({ status: 200, text: "" }));
    const { w, doc } = makeWin(true);
    applyNavGuard(w, LOC, ENGINE);
    doc.proto.write("<p>x</p>");
    const m = /^<script>([\s\S]*?)<\/script>/.exec(doc.written[0]);
    expect(m).toBeTruthy();
    return m![1];
  }
  const run = (body: string, win: Record<string, any>) => new Function("window", body)(win);

  it("the emitted prelude contains the __zl install", () => {
    const pre = preludeBody();
    expect(pre).toContain("if(!window.__zl)");
    expect(pre).toMatch(/window\.__zl\s*=\s*\(a&&a\.__zl\)\|\|window\.location/);
  });

  it("installs the topmost same-origin ancestor's vloc as __zl", () => {
    const vloc = { href: "https://browserbench.org/JetStream3.0/" };
    const parent: Record<string, any> = { document: {}, __zl: vloc };
    parent.parent = parent;
    const win: Record<string, any> = { location: { href: LOC }, parent };
    run(preludeBody(), win);
    expect(win.__zlAnc).toBe(parent);
    expect(win.__zl).toBe(vloc);
  });

  it("falls back to the realm's own location when no ancestor has __zl", () => {
    const parent: Record<string, any> = { document: {} };
    parent.parent = parent;
    const win: Record<string, any> = { location: { href: LOC }, parent };
    run(preludeBody(), win);
    expect(win.__zl).toBe(win.location);
  });

  it("a broken ancestor walk still installs __zl (separate try block)", () => {
    const win: Record<string, any> = { location: { href: LOC } };
    Object.defineProperty(win, "parent", {
      get() {
        throw new Error("cross-origin");
      },
    });
    run(preludeBody(), win);
    expect(win.__zl).toBe(win.location);
  });

  it("does not clobber a realm that already has the engine vloc", () => {
    const own = { href: "https://engine.host/vloc" };
    const parent: Record<string, any> = { document: {}, __zl: { href: "ancestor" } };
    parent.parent = parent;
    const win: Record<string, any> = { location: { href: LOC }, parent, __zl: own };
    run(preludeBody(), win);
    expect(win.__zl).toBe(own);
  });

  it("a sentinel-renamed location read finds its definition end to end", () => {
    /* renamed read plus defining prelude must both land */
    installXHR((c) =>
      c.method === "POST" && c.url === RW
        ? { status: 200, text: String(c.body).replace(/\blocation\./g, "__zl.") }
        : { status: 404, text: "" },
    );
    const { w, doc } = makeWin(true);
    applyNavGuard(w, LOC, ENGINE);
    doc.proto.write("<script>var u = location.href;</script>");
    const out = doc.written[0];
    expect(out).toContain("var u = __zl.href;");
    const m = /^<script>([\s\S]*?)<\/script>/.exec(out);
    expect(m).toBeTruthy();
    const win: Record<string, any> = { location: { href: LOC } };
    expect(() => new Function("window", m![1])(win)).not.toThrow();
    expect(win.__zl).toBe(win.location);
  });
});

describe("docwrite realm gets the __zlLocation key via the /zl-rw/ body (#841)", () => {
  const KEY_SNIPPET = "try{var K=Symbol.for('__zlLocation'),OP=Object.prototype;Object.defineProperty(OP,K,{get:function(){return this===window||this===document?window.__zl||this.location:this.location},configurable:true,enumerable:false})}catch(e){}";

  it("pdfjs mock shape: P.window[Symbol.for('__zlLocation')].protocol resolves instead of throwing", () => {
    installXHR((c) =>
      c.method === "POST" && c.url === RW
        ? { status: 200, text: KEY_SNIPPET + "\n" + String(c.body).replace(/\bPdfJS_window\.window\.location\b/g, "PdfJS_window.window[Symbol.for('__zlLocation')]") }
        : { status: 404, text: "" },
    );
    const { w, doc } = makeWin(true);
    applyNavGuard(w, LOC, ENGINE);
    doc.proto.write("<script>var PdfJS_window = Object.create(window); PdfJS_window.window = PdfJS_window; PdfJS_window.location = { protocol: '' }; var protocol = PdfJS_window.window.location.protocol;</script>");
    const sandbox: Record<string, unknown> = {};
    vm.createContext(sandbox);
    vm.runInContext("var document = {}; var window = { location: { href: " + JSON.stringify(LOC) + " } }; window.window = window; window.parent = window;", sandbox);
    const re = /<script>([\s\S]*?)<\/script>/g;
    for (const chunk of doc.written) {
      let m: RegExpExecArray | null;
      while ((m = re.exec(chunk)) !== null) vm.runInContext(m[1], sandbox);
    }
    expect(vm.runInContext("protocol", sandbox)).toBe("");
    const viaKey = vm.runInContext("var P = Object.create(window); P.window = P; P.location = { protocol: 'fallback' }; P.window[Symbol.for('__zlLocation')].protocol", sandbox);
    expect(viaKey).toBe("fallback");
    const win = (sandbox as Record<string, any>).window;
    expect(win.__zl).toBe(win.location);
    expect(vm.runInContext("window[Symbol.for('__zlLocation')]", sandbox)).toBe(win.__zl);
  });
});
