import { describe, expect, it } from "vitest";
import { DIAG } from "../diag";
import { frameStreamBody, TRANSPORT_BODY_BOUND } from "../transport-body";

/* #745 follow-up red-proof: on the default wisp path an unannounced
   stream body reached the vendored request with no content-length and
   was framed bodyless, so length-requiring upstreams (x.com guest
   activate.json) never answered and the page reloaded in a loop. The
   transport seam now buffers such a body and sets content-length. */

function streamOf(chunks: (string | Uint8Array)[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(typeof c === "string" ? enc.encode(c) : c);
      controller.close();
    },
  });
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    total += value.byteLength;
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    buf.set(p, off);
    off += p.byteLength;
  }
  return buf;
}

describe("frameStreamBody (#745 follow-up: default wisp path)", () => {
  it("buffers an unannounced stream body byte-exact and sets content-length", async () => {
    const before = DIAG.snapshot(0).events.length;
    const init: { headers?: HeadersInit | null; body?: BodyInit | null } = {
      headers: new Headers(),
      body: streamOf(["hello", "-", "world"]),
    };
    await frameStreamBody(init);
    expect(init.body).toBeInstanceOf(ArrayBuffer);
    expect(new TextDecoder().decode(new Uint8Array(init.body as ArrayBuffer))).toBe("hello-world");
    expect((init.headers as Headers).get("content-length")).toBe("11");
    const events = DIAG.snapshot(0).events.slice(before);
    expect(events.some((e) => /content-length set \(#745 follow-up\)/.test(e.message))).toBe(true);
  });

  it("normalizes a plain header array into a Headers instance", async () => {
    const init: { headers?: HeadersInit | null; body?: BodyInit | null } = {
      headers: [["x-test", "1"]],
      body: streamOf(["abc"]),
    };
    await frameStreamBody(init);
    expect(init.headers).toBeInstanceOf(Headers);
    expect((init.headers as Headers).get("x-test")).toBe("1");
    expect((init.headers as Headers).get("content-length")).toBe("3");
  });

  it("keeps the one-shot stream shape over the bound and invents no content-length", async () => {
    const before = DIAG.snapshot(0).events.length;
    const big = new Uint8Array(TRANSPORT_BODY_BOUND);
    const init: { headers?: HeadersInit | null; body?: BodyInit | null } = {
      headers: new Headers(),
      body: streamOf([big, new Uint8Array([7])]),
    };
    await frameStreamBody(init);
    expect(init.body).toBeInstanceOf(ReadableStream);
    expect((init.headers as Headers).get("content-length")).toBeNull();
    const out = await readAll(init.body as ReadableStream<Uint8Array>);
    expect(out.byteLength).toBe(TRANSPORT_BODY_BOUND + 1);
    expect(out[TRANSPORT_BODY_BOUND]).toBe(7);
    const events = DIAG.snapshot(0).events.slice(before);
    expect(events.some((e) => /streaming one-shot without content-length \(#745 follow-up\)/.test(e.message))).toBe(true);
  });

  it("leaves an announced stream body untouched", async () => {
    const init: { headers?: HeadersInit | null; body?: BodyInit | null } = {
      headers: new Headers({ "content-length": "5" }),
      body: streamOf(["hello"]),
    };
    await frameStreamBody(init);
    expect(init.body).toBeInstanceOf(ReadableStream);
    expect((init.headers as Headers).get("content-length")).toBe("5");
  });

  it("leaves non-stream and absent bodies untouched", async () => {
    const s = { headers: new Headers(), body: "str" as BodyInit };
    await frameStreamBody(s);
    expect(s.body).toBe("str");
    expect(s.headers.get("content-length")).toBeNull();
    const ab = { headers: new Headers(), body: new Uint8Array([1, 2, 3]).buffer as BodyInit };
    await frameStreamBody(ab);
    expect(ab.body).toBeInstanceOf(ArrayBuffer);
    expect((ab.body as ArrayBuffer).byteLength).toBe(3);
    expect(ab.headers.get("content-length")).toBeNull();
    const none = { headers: new Headers(), body: undefined as BodyInit | undefined };
    await frameStreamBody(none);
    expect(none.body).toBeUndefined();
  });
});
