import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/* #826: the wasm Rewriter is stateful across chunks (St::Raw retained
   in buf), so a shared instance across concurrent response streams would
   corrupt interleaved output. This pins the construction sites: every
   rewriteStream / cssRewriteStream call builds its OWN instance, and two
   documents streamed concurrently produce byte-identical output to serial. */

const state = vi.hoisted(() => ({ rewriters: [] as any[], css: [] as any[] }));
vi.mock("../rewriter_wasm/rewriter_wasm.js", () => ({
  default: async () => {},
  JsRewriter: class {
    chunks: string[] = [];
    constructor(public origin: string, public base: string) {
      state.rewriters.push(this);
    }
    set_location_policy() {}
    process(s: string) {
      this.chunks.push(s);
      return s;
    }
    finish() {
      return "";
    }
    take_location_events() {
      return "";
    }
    free() {}
  },
  JsCssRewriter: class {
    constructor(public origin: string, public base: string) {
      state.css.push(this);
    }
    process(s: string) {
      return s;
    }
    finish() {
      return "";
    }
    free() {}
  },
}));

import { cssRewriteStream, initTransform, rewriteStream } from "../transform";

const enc = new TextEncoder();
const streamOf = (s: string) => new Response(enc.encode(s)).body!;

async function readAll(rs: ReadableStream<Uint8Array>): Promise<string> {
  const r = rs.getReader();
  const dec = new TextDecoder();
  let out = "";
  for (;;) {
    const { done, value } = await r.read();
    if (done) break;
    out += dec.decode(value, { stream: true });
  }
  return out + dec.decode();
}

/* Read two streams strictly alternately so chunk calls interleave. */
async function readInterleaved(a: ReadableStream<Uint8Array>, b: ReadableStream<Uint8Array>): Promise<[string, string]> {
  const ra = a.getReader();
  const rb = b.getReader();
  const dec = new TextDecoder();
  let oa = "";
  let ob = "";
  for (;;) {
    const [da, db] = await Promise.all([ra.read(), rb.read()]);
    if (da.value) oa += dec.decode(da.value, { stream: true });
    if (db.value) ob += dec.decode(db.value, { stream: true });
    if (da.done && db.done) break;
  }
  return [oa + dec.decode(), ob + dec.decode()];
}

beforeEach(() => {
  state.rewriters = [];
  state.css = [];
  vi.stubGlobal("self", { location: { origin: "https://engine.example", href: "https://engine.example/sw.js" } });
  initTransform({
    routeReady: async () => {},
    routeKey: () => null,
    fpScript: () => null,
    siteScript: async () => null,
    setDegraded: () => {},
    lazyImages: () => false,
  });
});
afterEach(() => vi.unstubAllGlobals());

const DOC_A = "<html><head><script>var a = 1;</script></head><body>alpha</body></html>";
const DOC_B = "<html><head><link rel=\"stylesheet\" href=\"/b.css\"></head><body>beta<script>var b = 2;</script></body></html>";

describe("#826 one wasm Rewriter per response stream", () => {
  it("two concurrent document streams build two instances and match serial output byte-for-byte", async () => {
    const serialA = await readAll(rewriteStream(streamOf(DOC_A), "https://a.example/", {} as any, [], "text/html", undefined, false));
    const serialB = await readAll(rewriteStream(streamOf(DOC_B), "https://b.example/", {} as any, [], "text/html", undefined, false));
    expect(state.rewriters.length).toBe(2);

    state.rewriters = [];
    const [outA, outB] = await readInterleaved(
      rewriteStream(streamOf(DOC_A), "https://a.example/", {} as any, [], "text/html", undefined, false),
      rewriteStream(streamOf(DOC_B), "https://b.example/", {} as any, [], "text/html", undefined, false),
    );
    expect(state.rewriters.length).toBe(2);
    expect(outA).toBe(serialA);
    expect(outB).toBe(serialB);
  });

  it("two concurrent css streams build two JsCssRewriter instances", async () => {
    const [oa, ob] = await readInterleaved(
      cssRewriteStream(streamOf("a{color:red}"), "https://a.example/s.css", "text/css"),
      cssRewriteStream(streamOf("b{color:blue}"), "https://b.example/t.css", "text/css"),
    );
    expect(state.css.length).toBe(2);
    expect(oa).toContain("color:red");
    expect(ob).toContain("color:blue");
  });
});
