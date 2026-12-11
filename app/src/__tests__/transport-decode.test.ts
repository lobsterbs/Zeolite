import { afterEach, describe, expect, it, vi } from "vitest";
import { acceptEncodingValue, decodeTransportResponse, stripDecodedFraming } from "../transport-body";
import { forwardedHeaders } from "../request";

const ENGINE = "https://engine.example";

async function compress(text: string, fmt: "gzip" | "deflate"): Promise<Uint8Array<ArrayBuffer>> {
  const cs = new CompressionStream(fmt);
  const w = cs.writable.getWriter();
  void w.write(new TextEncoder().encode(text));
  void w.close();
  return new Uint8Array(await new Response(cs.readable).arrayBuffer());
}

type RawResp = Response & { rawHeaders?: Array<[string, string]> };

describe("decodeTransportResponse (#843 wire accept-encoding)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  it("decodes a gzip body and strips content-encoding and content-length from headers and rawHeaders", async () => {
    const gz = await compress("<html>hello wire</html>", "gzip");
    const r = new Response(gz, {
      headers: { "content-encoding": "gzip", "content-length": String(gz.byteLength), "content-type": "text/html" },
    }) as RawResp;
    r.rawHeaders = [
      ["content-encoding", "gzip"],
      ["content-length", String(gz.byteLength)],
      ["content-type", "text/html"],
    ];
    const out = decodeTransportResponse(r) as RawResp;
    expect(out.headers.get("content-encoding")).toBeNull();
    expect(out.headers.get("content-length")).toBeNull();
    expect(await out.text()).toBe("<html>hello wire</html>");
    expect(out.rawHeaders).toEqual([["content-type", "text/html"]]);
  });

  it("decodes a deflate body", async () => {
    const df = await compress("deflated payload", "deflate");
    const r = new Response(df, { headers: { "content-encoding": "deflate" } });
    expect(await decodeTransportResponse(r).text()).toBe("deflated payload");
  });

  it("passes a br body through untouched when the runtime cannot decode brotli", async () => {
    const RealDS = globalThis.DecompressionStream;
    vi.stubGlobal("DecompressionStream", function (fmt: string) {
      if (fmt !== "gzip" && fmt !== "deflate") throw new Error("unsupported format");
      return new RealDS(fmt as "gzip");
    });
    const r = new Response("br-bytes", { headers: { "content-encoding": "br", "content-length": "8" } }) as RawResp;
    r.rawHeaders = [["content-encoding", "br"]];
    const out = decodeTransportResponse(r) as RawResp;
    expect(out.headers.get("content-encoding")).toBe("br");
    expect(out.rawHeaders).toEqual([["content-encoding", "br"]]);
    expect(await out.text()).toBe("br-bytes");
  });

  it("passes an unencoded body through untouched", async () => {
    const r = new Response("plain", { headers: { "content-type": "text/html" } });
    const out = decodeTransportResponse(r);
    expect(await out.text()).toBe("plain");
    expect(out.headers.get("content-type")).toBe("text/html");
  });
});

describe("stripDecodedFraming (epoxy seam: the client already decoded)", () => {
  it("passes an epoxy-decoded gzip body through and strips the framing headers", async () => {
    const r = new Response("<html>decoded wire</html>", {
      headers: { "content-encoding": "gzip", "content-length": "9", "content-type": "text/html" },
    }) as RawResp;
    r.rawHeaders = [
      ["content-encoding", "gzip"],
      ["content-length", "9"],
      ["content-type", "text/html"],
    ];
    const out = stripDecodedFraming(r) as RawResp;
    expect(out.headers.get("content-encoding")).toBeNull();
    expect(out.headers.get("content-length")).toBeNull();
    expect(await out.text()).toBe("<html>decoded wire</html>");
    expect(out.rawHeaders).toEqual([["content-type", "text/html"]]);
  });

  it("passes an epoxy-decoded br body through and strips the framing headers", async () => {
    const r = new Response("br-decoded", { headers: { "content-encoding": "br" } }) as RawResp;
    const out = stripDecodedFraming(r);
    expect(out.headers.get("content-encoding")).toBeNull();
    expect(await out.text()).toBe("br-decoded");
  });

  it("leaves encodings the epoxy client does not decode untouched", async () => {
    const r = new Response("zstd-bytes", { headers: { "content-encoding": "zstd" } }) as RawResp;
    r.rawHeaders = [["content-encoding", "zstd"]];
    const out = stripDecodedFraming(r) as RawResp;
    expect(out.headers.get("content-encoding")).toBe("zstd");
    expect(out.rawHeaders).toEqual([["content-encoding", "zstd"]]);
    expect(await out.text()).toBe("zstd-bytes");
  });

  it("the seam decoder double-decodes an epoxy body (why the epoxy site must strip)", async () => {
    const r = new Response("<html>decoded wire</html>", { headers: { "content-encoding": "gzip" } });
    await expect(decodeTransportResponse(r).text()).rejects.toThrow();
  });
});

describe("forwardedHeaders accept-encoding (#843)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("rewrite-required destinations advertise the supported set (never identity)", () => {
    vi.stubGlobal("self", { location: { origin: ENGINE } });
    const req = {
      destination: "document",
      method: "GET",
      mode: "navigate",
      headers: new Headers(),
      referrer: "",
    } as unknown as Request;
    const ae = forwardedHeaders(req, "https://example.com/").get("accept-encoding");
    expect(ae).toBe(acceptEncodingValue());
    expect(ae).toBe("gzip, deflate, br, zstd");
  });

  it("other requests advertise the same supported set", () => {
    vi.stubGlobal("self", { location: { origin: ENGINE } });
    const req = {
      destination: "",
      method: "GET",
      mode: "cors",
      headers: new Headers(),
      referrer: "",
    } as unknown as Request;
    expect(forwardedHeaders(req, "https://example.com/api").get("accept-encoding")).toBe(acceptEncodingValue());
  });
});

describe("wire accept-encoding is the full Chrome set; decode follows runtime support", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const fakeDS = (allowed: string[]) => {
    const RealDS = globalThis.DecompressionStream;
    return function (fmt: string) {
      if (!allowed.includes(fmt)) throw new Error("unsupported format");
      if (fmt === "br" || fmt === "zstd") {
        const tag = fmt + ":";
        return new TransformStream({
          transform(chunk, ctl) {
            ctl.enqueue(new TextEncoder().encode(tag + new TextDecoder().decode(chunk)));
          },
        });
      }
      return new RealDS(fmt as "gzip");
    };
  };

  it("advertises and decodes br/zstd when the runtime supports them", async () => {
    vi.stubGlobal("DecompressionStream", fakeDS(["gzip", "deflate", "br", "zstd"]));
    expect(acceptEncodingValue()).toBe("gzip, deflate, br, zstd");
    const rb = new Response("hello", { headers: { "content-encoding": "br" } });
    const ob = decodeTransportResponse(rb);
    expect(ob.headers.get("content-encoding")).toBeNull();
    expect(await ob.text()).toBe("br:hello");
    const rz = new Response("hey", { headers: { "content-encoding": "zstd" } });
    expect(await decodeTransportResponse(rz).text()).toBe("zstd:hey");
  });

  it("advertises the full set even when decode lacks br/zstd", async () => {
    vi.stubGlobal("DecompressionStream", fakeDS(["gzip", "deflate"]));
    expect(acceptEncodingValue()).toBe("gzip, deflate, br, zstd");
    const rb = new Response("hello", { headers: { "content-encoding": "br" } });
    const out = decodeTransportResponse(rb);
    expect(out.headers.get("content-encoding")).toBe("br");
    expect(await out.text()).toBe("hello");
  });
});
