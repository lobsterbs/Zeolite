import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

const mockState = vi.hoisted(() => ({ initFails: false, base: undefined as string | undefined, trace: false, traceDecisions: undefined as string | undefined, fp: null as unknown }));

vi.mock("../rewriter_wasm/rewriter_wasm.js", () => {
  class JsRewriter {
    process(s: string) {
      return s;
    }
    finish() {
      return "";
    }

    take_base() {
      return mockState.base;
    }
    add_injection(_p: string) {}
    set_blocked_hosts(_h: string[]) {}
    set_lazy_images() {}

    set_trace(on: boolean) { mockState.trace = on; }
    take_trace() { return mockState.trace ? (mockState.traceDecisions ?? "[]") : "[]"; }
  }
  class JsCssRewriter {
    process(s: string) {
      return s;
    }
    finish() {
      return "";
    }
  }
  return {
    JsRewriter,
    JsCssRewriter,
    rewriteCss: (css: string) => css,
    rewriteJsBody: (js: string) => js,
    globalsStats: () => "0,0,0",
    default: async () => {
      if (mockState.initFails) throw new Error("wasm 404");
    },
  };
});

vi.mock("../swstate", async (importOriginal) => ({ ...(await importOriginal<object>()), getFpProfile: () => mockState.fp }));

import { cssRewriteStream, initTransform, isCss, isHtml, isJs, rawFrom, rewriteStream } from "../transform";
import { activeStreams } from "../streams-alive";
import type { TransformDeps } from "../transform";
import { initScript, vPath } from "../pageload";
import { setTracing, tracingSnapshot, tracingResetForTests } from "../tracing";
import { b64uEncode, setRouteKeys, setScheme } from "../codec";

const BASE = "https://target.example/page";
const enc = new TextEncoder();

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode(ch));
      c.close();
    },
  });
}

async function readAll(s: ReadableStream<Uint8Array>): Promise<string> {
  const r = s.getReader();
  let out = "";
  for (;;) {
    const { done, value } = await r.read();
    if (done) break;
    out += new TextDecoder().decode(value);
  }
  return out;
}

function resp(ct: string): Response {
  return new Response("", { headers: { "content-type": ct } });
}

const setDegraded = vi.fn((_reason: string) => {});
const siteScript = vi.fn(async (_base: string) => null);

function deps(): TransformDeps {
  return {
    routeReady: () => Promise.resolve(),
    routeKey: () => "a2V5",
    fpScript: () => null,
    siteScript,
    setDegraded,
    lazyImages: () => false,
  };
}

async function freshTransform() {
  vi.resetModules();
  const t = await import("../transform");
  t.initTransform(deps());
  return t;
}

beforeEach(() => {
  mockState.initFails = false;
  mockState.base = undefined;
  mockState.trace = false;
  mockState.traceDecisions = undefined;
  setDegraded.mockClear();
  siteScript.mockClear();
  (globalThis as unknown as { self: unknown }).self = {
    location: { origin: "https://engine.example", href: "https://engine.example/sw.js" },
  };
  initTransform(deps());
});

describe("content classification (#86)", () => {
  it("classifies html, xhtml, css and js bodies", () => {
    expect(isHtml(resp("text/html"))).toBe(true);
    expect(isHtml(resp("application/xhtml+xml"))).toBe(true);
    expect(isHtml(resp("text/css"))).toBe(false);
    expect(isCss(resp("text/css"))).toBe(true);
    expect(isCss(resp("text/html"))).toBe(false);
    expect(isJs(resp("text/javascript"))).toBe(true);
    expect(isJs(resp("application/javascript"))).toBe(true);
    expect(isJs(resp("text/html"))).toBe(false);
    expect(isHtml(resp("image/png"))).toBe(false);
  });
});

describe("rewriteStream (#86)", () => {
  const DOC = '<!DOCTYPE html><html><head><title>t</title></head><body>hi</body></html>';
  const SPLICED = "<!DOCTYPE html>" + initScript(BASE, null, "native", "off", "off", true) + "<html><head><title>t</title></head><body>hi</body></html>";

  it("splices the init script after the doctype on a streamed (multi-chunk) response", async () => {
    const out = await readAll(rewriteStream(streamOf([DOC.slice(0, 20), DOC.slice(20, 30), DOC.slice(30)]), BASE, {}, [], "text/html"));
    expect(out).toBe(SPLICED);

    expect(siteScript).toHaveBeenCalledWith(BASE);
  });

  it("non-streamed single-chunk response gets the same splice", async () => {
    const out = await readAll(rewriteStream(streamOf([DOC]), BASE, {}, [], "text/html; charset=utf-8"));
    expect(out).toBe(SPLICED);
  });

  it("decodes a split UTF-16 BOM before a conflicting HTML header", async () => {
    const bytes = new Uint8Array([0xff, 0xfe, ...Array.from(DOC).flatMap(ch => [ch.charCodeAt(0), 0])]);
    const stream = new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(bytes.slice(0, 1)); c.enqueue(bytes.slice(1, 2)); c.enqueue(bytes.slice(2)); c.close(); },
    });
    expect(await readAll(rewriteStream(stream, BASE, {}, [], "text/html; charset=utf-8"))).toBe(SPLICED);
  });

  it("keeps UTF-8 text when a split BOM contradicts a legacy charset header", async () => {
    const html = "<html><body>café</body></html>";
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...enc.encode(html)]);
    const stream = new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(bytes.slice(0, 1)); c.enqueue(bytes.slice(1, 2)); c.enqueue(bytes.slice(2)); c.close(); },
    });
    const out = await readAll(rewriteStream(stream, BASE, {}, [], "text/html; charset=windows-1252"));
    expect(out).toContain("café");
    expect(out).not.toContain("ï»¿");
  });

  it("prefers the active fingerprint script and skips the site lookup", async () => {
    initTransform({
      routeReady: () => Promise.resolve(),
      routeKey: () => "a2V5",
      fpScript: () => "/*fp*/",
      siteScript,
      setDegraded,
      lazyImages: () => false,
    });
    const out = await readAll(rewriteStream(streamOf([DOC]), BASE, {}, [], "text/html"));
    expect(out).toContain("/*fp*/");
    expect(siteScript).not.toHaveBeenCalled();
  });

  it("injects at stream start when no doctype ever arrives", async () => {
    const out = await readAll(rewriteStream(streamOf(["<html>plain</html>"]), BASE, {}, [], "text/html"));
    expect(out.startsWith(initScript(BASE, null, "native", "off", "off", true))).toBe(true);
    expect(out.endsWith("<html>plain</html>")).toBe(true);
  });

  it("fires onDone once the stream completes", async () => {
    const done = vi.fn();
    await readAll(rewriteStream(streamOf([DOC]), BASE, {}, [], "text/html", done));
    expect(done).toHaveBeenCalledTimes(1);
  });

  it("reports wasm init failure through setDegraded and errors the stream", async () => {
    mockState.initFails = true;
    const t = await freshTransform();
    const out = t.rewriteStream(streamOf(["<html>x</html>"]), BASE, {}, [], "text/html");
    await expect(readAll(out)).rejects.toThrow("wasm 404");
    await new Promise((r) => setTimeout(r, 20));
    expect(setDegraded.mock.calls.some((c) => String(c[0]).startsWith("rewriter wasm: "))).toBe(true);
  });
});

describe("cssRewriteStream (#86)", () => {
  it("streams stylesheet chunks through and fires onDone", async () => {
    const css = "body{background:url(a.png)}";
    const done = vi.fn();
    const out = await readAll(cssRewriteStream(streamOf([css.slice(0, 10), css.slice(10)]), BASE, "text/css", done));
    expect(out).toBe(css);
    expect(done).toHaveBeenCalledTimes(1);
  });

  it("a UTF-8 BOM beats a mislabeled header label and never reaches the output", async () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...enc.encode('a{content:"\u00e9"}')]);

    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes.slice(0, 2));
        c.enqueue(bytes.slice(2));
        c.close();
      },
    });
    const out = await readAll(cssRewriteStream(body, BASE, "text/css; charset=ISO-8859-1"));
    expect(out).toBe('a{content:"\u00e9"}');
  });

  it("a header label still decodes a BOM-less legacy stylesheet", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([0x61, 0x7b, 0x7d, 0xe9]));
        c.close();
      },
    });
    expect(await readAll(cssRewriteStream(body, BASE, "text/css; charset=ISO-8859-1"))).toBe("a{}\u00e9");
  });
});

describe("rawFrom (#86)", () => {
  it("passes the held head chunk and the rest through untouched", async () => {
    const body = streamOf(["head-", "middle-", "tail"]);
    const reader = body.getReader();
    const { value: head } = await reader.read();
    const out = await readAll(rawFrom(head, reader));
    expect(out).toBe("head-middle-tail");
  });
});

describe("transformer seams (#86)", () => {
  it("prewarm swallows init failure and reports it", async () => {
    mockState.initFails = true;
    const t = await freshTransform();
    t.prewarmRewriter();
    await new Promise((r) => setTimeout(r, 20));
    expect(setDegraded.mock.calls.some((c) => String(c[0]).startsWith("rewriter wasm: "))).toBe(true);
  });

  it("rewriteJsBody runs the one-shot pass through the seam", async () => {
    const t = await freshTransform();
    const out = await t.rewriteJsBody("var u='/x';", BASE);
    expect(out).toBe("var u='/x';");
  });
});

describe("stream lifecycle (#201)", () => {
  it("rawFrom cancels the upstream reader when the consumer cancels", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode("head-"));
      },
      cancel() {
        cancelled = true;
      },
    });
    const reader = body.getReader();
    const { value: head } = await reader.read();
    const wrapped = rawFrom(head, reader);
    const r = wrapped.getReader();
    expect(new TextDecoder().decode((await r.read()).value!)).toBe("head-");
    await r.cancel();
    await new Promise((res) => setTimeout(res, 20));
    expect(cancelled).toBe(true);
  });

  it("rewriteStream cancels the upstream reader when the consumer cancels", async () => {
    const DOC = "<!DOCTYPE html><html><head><title>t</title></head><body>hi</body></html>";
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(DOC));
      },
      cancel() {
        cancelled = true;
      },
    });
    const wrapped = rewriteStream(body, BASE, {}, [], "text/html; charset=utf-8");
    const r = wrapped.getReader();
    expect(new TextDecoder().decode((await r.read()).value!)).toContain("<!DOCTYPE html>");
    await r.cancel();
    await new Promise((res) => setTimeout(res, 20));
    expect(cancelled).toBe(true);
  });

  it("rewriteStream settles the heartbeat when the pre-pump await rejects", async () => {
    initTransform({
      routeReady: () => Promise.reject(new Error("no key")),
      routeKey: () => "a2V5",
      fpScript: () => null,
      siteScript,
      setDegraded,
      lazyImages: () => false,
    });
    const out = rewriteStream(streamOf(["<html>x</html>"]), BASE, {}, [], "text/html");
    await expect(readAll(out)).rejects.toThrow("no key");
    await new Promise((res) => setTimeout(res, 20));
    expect(activeStreams()).toBe(0);
  });

  it("cssRewriteStream cancels the upstream reader when the consumer cancels", async () => {
    let cancelled = false;
    const css = "/*" + "x".repeat(70) + "*/body{background:url(a.png)}";
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(css));
      },
      cancel() {
        cancelled = true;
      },
    });
    const wrapped = cssRewriteStream(body, BASE, "text/css");
    const r = wrapped.getReader();
    expect(new TextDecoder().decode((await r.read()).value!)).toContain("body{background:url(a.png)}");
    await r.cancel();
    await new Promise((res) => setTimeout(res, 20));
    expect(cancelled).toBe(true);
  });
});

describe("rewriteStream (#531 sri collector)", () => {
  it("collects script and stylesheet integrity pairs from a served document", async () => {
    const notes: Array<[string, string]> = [];
    const doc =
      '<html><head><script src="/a.js" integrity="sha256-AAA"></script>' +
      '<link rel="stylesheet" href="/s.css" integrity="sha512-BBB"></head><body>hi</body></html>';
    await readAll(
      rewriteStream(streamOf([doc]), BASE, {}, [], "text/html", undefined, true, (abs, integ) =>
        notes.push([abs, integ]),
      ),
    );
    expect(notes).toEqual([
      ["https://target.example/a.js", "sha256-AAA"],
      ["https://target.example/s.css", "sha512-BBB"],
    ]);
  });

  it("holds a tag split across chunks and skips collection for fetch/XHR html", async () => {
    const notes: Array<[string, string]> = [];
    const doc = '<html><head><script src="/split.js" integrity="sha256-K"></script></head></html>';
    await readAll(
      rewriteStream(streamOf([doc.slice(0, 22), doc.slice(22)]), BASE, {}, [], "text/html", undefined, true, (abs, integ) =>
        notes.push([abs, integ]),
      ),
    );
    expect(notes).toEqual([["https://target.example/split.js", "sha256-K"]]);
    const none: Array<[string, string]> = [];
    await readAll(
      rewriteStream(streamOf([doc]), BASE, {}, [], "text/html", undefined, false, (abs, integ) =>
        none.push([abs, integ]),
      ),
    );
    expect(none).toEqual([]);
  });
});

describe("effective base delivery (#532)", () => {
  const DOC = '<!DOCTYPE html><html><head><base href="x"></head><body>hi</body></html>';

  it("vPath is the hostless destination path", () => {
    expect(vPath("https://cdn.example/assets/dir/?q=1#f")).toBe("/assets/dir/?q=1#f");
    expect(vPath("ftp://x.example/a")).toBe("");
    expect(vPath("not a url")).toBe("");
  });

  it("drains the folded base once per distinct value through onVbase", async () => {
    mockState.base = "https://cdn.example/assets/dir/";
    const seen: string[] = [];
    const out = await readAll(
      rewriteStream(
        streamOf([DOC.slice(0, 30), DOC.slice(30)]),
        BASE, {}, [], "text/html",
        undefined, true, undefined, undefined,
        (vb) => seen.push(vb),
      ),
    );
    expect(out).toContain("<base");

    expect(seen).toEqual(["/assets/dir/"]);
  });

  it("never fires onVbase without a folded base", async () => {
    const seen: string[] = [];
    await readAll(
      rewriteStream(
        streamOf([DOC]), BASE, {}, [], "text/html",
        undefined, true, undefined, undefined,
        (vb) => seen.push(vb),
      ),
    );
    expect(seen).toEqual([]);
  });
});

describe("rewrite tracing (#529)", () => {
  const DOC = '<!DOCTYPE html><html><head><title>t</title></head><body>hi</body></html>';
  afterEach(() => tracingResetForTests());

  it("drains wasm rewriter decisions into the trace ring", async () => {
    setTracing(true);
    mockState.traceDecisions =
      '[{"pass":"html-url","decision":"routed","n":3},{"pass":"js-literal","decision":"rewritten","n":1}]';
    const out = await readAll(
      rewriteStream(
        streamOf([DOC]), BASE, {}, [], "text/html",
        undefined, true, undefined, undefined, undefined,
        "zl-t-trace-1",
      ),
    );
    expect(out).toContain("<body>hi</body>");
    const s = tracingSnapshot(0);
    expect(s.entries.filter((x) => x.subsystem === "rewriter")).toEqual([
      { seq: expect.any(Number), ts: expect.any(Number), subsystem: "rewriter",
        rule: "html-url", original: "routed", result: "count=3", traceId: "zl-t-trace-1" },
      { seq: expect.any(Number), ts: expect.any(Number), subsystem: "rewriter",
        rule: "js-literal", original: "rewritten", result: "count=1", traceId: "zl-t-trace-1" },
    ]);
    tracingResetForTests();
  });

  it("does not drain while tracing is off", async () => {
    mockState.traceDecisions = '[{"pass":"html-url","decision":"routed","n":9}]';
    await readAll(
      rewriteStream(
        streamOf([DOC]), BASE, {}, [], "text/html",
        undefined, true, undefined, undefined, undefined,
        "zl-t-trace-2",
      ),
    );
    const s = tracingSnapshot(0);
    expect(s.entries.filter((x) => x.subsystem === "rewriter")).toEqual([]);
    expect(mockState.trace).toBe(false);
    tracingResetForTests();
  });
});
describe("cosmetic style splice (#551)", () => {
  const DOC = "<!doctype html><html><head><title>t</title></head><body></body></html>";
  const TAG = '<style data-zl-cosmetic>.banner-ad{display:none!important}</style>';

  it("the cosmetic <style> rides the init splice after the doctype", async () => {
    const out = await readAll(
      rewriteStream(streamOf([DOC]), BASE, {}, [], "text/html",
        undefined, true, undefined, undefined, undefined, undefined, TAG),
    );
    expect(out).toContain(TAG);

    expect(out.startsWith("<!doctype html>")).toBe(true);
    expect(out.indexOf("data-zl-cosmetic")).toBeLessThan(out.indexOf("<title>"));
  });

  it("injectInit=false (fetch/XHR HTML) never receives cosmetics", async () => {
    const out = await readAll(
      rewriteStream(streamOf([DOC]), BASE, {}, [], "text/html",
        undefined, false, undefined, undefined, undefined, undefined, TAG),
    );
    expect(out).not.toContain("data-zl-cosmetic");
  });

  it("an empty cosmetic parameter splices nothing extra", async () => {
    const out = await readAll(
      rewriteStream(streamOf([DOC]), BASE, {}, [], "text/html"),
    );
    expect(out).not.toContain("data-zl-cosmetic");
    expect(out).toContain("<!doctype html>");
  });
});

describe("#705: the emitted base re-anchors on the clean path (stored-handle transport)", () => {
  const KEY = b64uEncode(new Uint8Array(16).map((_, i) => i * 3 + 1));

  const TAG705 = "<style data-zl-cosmetic>705</style>";

  afterEach(() => {

    setRouteKeys([]);
    setScheme("/j/");
  });

  it("mints the folded base into the emitted base tag", async () => {
    setRouteKeys([KEY]);
    mockState.base = "https://cdn.example/assets/dir/";
    const onVbase = vi.fn();
    const doc705 = "<!doctype html><html><head><base href=\"x\"><base href=\"y\"><title>t</title></head><body></body></html>";
    const out = await readAll(
      rewriteStream(streamOf([doc705]), BASE, {}, [], "text/html",
        undefined, true, undefined, undefined, onVbase, undefined, TAG705),
    );
    const m705 = out.match(/<base href="([^"]*)"/);
    if (m705 === null) throw new Error("#705: no base tag emitted");

    expect(m705[1]).toBe("/assets/dir/");
    expect(m705[1]).not.toContain("zlNavh=");

    expect(onVbase).toHaveBeenCalledWith("/assets/dir/");

    expect(out).toContain('<base href="y">');
  });

  it("falls back to the untouched tag when the clean tail refuses (engine-shaped base)", async () => {
    setRouteKeys([]);
    setScheme("/j/");
    mockState.base = "https://cdn.example/j/assets/";
    const doc705 = "<!doctype html><html><head><base href=\"x\"></head><body></body></html>";
    const out = await readAll(
      rewriteStream(streamOf([doc705]), BASE, {}, [], "text/html",
        undefined, true, undefined, undefined, undefined, undefined, TAG705),
    );
    expect(out).toContain('<base href="x">');
  });
});

describe("#824: rewrite output is byte-identical across the identity and inflate paths", () => {
  const DOC824 = "<!doctype html><html><head><base href=\"https://site.example/\"><script src=\"/a.js\"></script><link rel=\"stylesheet\" href=\"/s.css\"></head><body><a href=\"/p\">x</a></body></html>";
  it("gunzip(gzip(doc)) rewrites to exactly the raw-bytes output", async () => {
    const raw = await readAll(rewriteStream(streamOf([DOC824]), BASE, {}, [], "text/html; charset=utf-8"));
    const gz = await new Response(new Blob([DOC824]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
    const plain = await new Response(new Blob([gz]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
    const text = new TextDecoder().decode(plain);
    const viaInflate = await readAll(rewriteStream(streamOf([text]), BASE, {}, [], "text/html; charset=utf-8"));
    expect(viaInflate).toBe(raw);
  });
});

describe("document identity diagnostics (#843)", () => {
  const profile = {
    matchUserAgent: false,
    userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36",
    platform: "Linux x86_64",
    languages: ["en-US", "en"],
    utcOffsetMin: 60,
    timezoneName: "Europe/Oslo",
    hardwareConcurrency: 8,
    deviceMemoryGB: 8,
    screen: { width: 1920, height: 1080, availWidth: 1920, availHeight: 1040, colorDepth: 24 },
    webglVendor: "Google Inc. (Intel)",
    webglRenderer: "ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (KBL GT2), OpenGL 4.6)",
  };

  it("records the profile the document actually received", async () => {
    vi.resetModules();
    const t = await import("../transform");
    const { DIAG } = await import("../diag");
    mockState.fp = profile;
    t.initTransform(deps());
    const start = DIAG.snapshot(0).lastSeq;
    const html = "<html><head><title>t</title></head><body>x</body></html>";
    const out = await readAll(t.rewriteStream(streamOf([html]), "https://accounts.google.com/v3/signin/identifier", {}, [], "text/html", undefined, true, undefined, undefined, undefined, "zl-trace-identity"));
    expect(out.length).toBeGreaterThan(0);
    const ev = DIAG.snapshot(start).events.filter((e) => e.message.startsWith("IDENTITY"));
    expect(ev).toHaveLength(1);
    expect(ev[0].traceId).toBe("zl-trace-identity");
    const detail = JSON.parse(ev[0].technicalReason ?? "{}");
    expect(detail.platform).toBe("Linux x86_64");
    expect(detail.deviceMemoryGB).toBe(8);
    expect(detail.src).toBe("global");
  });

  it("says so when no profile is applied", async () => {
    vi.resetModules();
    const t = await import("../transform");
    const { DIAG } = await import("../diag");
    mockState.fp = null;
    t.initTransform(deps());
    const start = DIAG.snapshot(0).lastSeq;
    const html = "<html><head></head><body>y</body></html>";
    await readAll(t.rewriteStream(streamOf([html]), "https://example.test/", {}, [], "text/html", undefined, true, undefined, undefined, undefined, "zl-trace-none"));
    const ev = DIAG.snapshot(start).events.filter((e) => e.message.startsWith("IDENTITY"));
    expect(ev).toHaveLength(1);
    expect(ev[0].message).toBe("IDENTITY no fingerprint profile");
  });
});
