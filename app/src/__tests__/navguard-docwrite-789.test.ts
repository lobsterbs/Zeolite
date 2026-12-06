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
