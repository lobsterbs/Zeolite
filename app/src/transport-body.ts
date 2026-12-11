function prefixStream(prefix: Uint8Array[], reader: ReadableStreamDefaultReader<Uint8Array>): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (i < prefix.length) {
        controller.enqueue(prefix[i++]);
        return;
      }
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } catch {
      }
    },
  });
}

export async function frameStreamBody(init: { headers?: HeadersInit | null; body?: BodyInit | null }): Promise<void> {
  const b = init.body;
  if (!(b instanceof ReadableStream)) return;
  const headers = init.headers instanceof Headers ? init.headers : new Headers(init.headers ?? undefined);
  init.headers = headers;
  if (headers.get("content-length") != null) return;
  const reader = b.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        parts.push(value);
        total += value.byteLength;
      }
      if (total > TRANSPORT_BODY_BOUND) {
        init.body = prefixStream(parts, reader);
        DIAG.emit({
          category: "TRANSPORT",
          severity: "warning",
          message:
            "stream body exceeds the transport body bound on the default wisp path; streaming one-shot without content-length (#745 follow-up)",
        });
        return;
      }
    }
  } catch (err) {
    try {
      await reader.cancel();
    } catch {
    }
    throw err;
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    buf.set(p, off);
    off += p.byteLength;
  }
  init.body = buf.buffer;
  headers.set("content-length", String(total));
  DIAG.emit({
    category: "TRANSPORT",
    severity: "info",
    message: "stream body buffered on the default wisp path: " + total + " bytes, content-length set (#745 follow-up)",
  });
}

import { DIAG } from "./diag";

export const TRANSPORT_BODY_BOUND = 8 * 1024 * 1024;

export async function materializeBlobBody(init: { headers?: HeadersInit | null; body?: BodyInit | null }): Promise<void> {
  const b = init.body;
  if (b instanceof Blob) {
    if (b.size > TRANSPORT_BODY_BOUND) {
      DIAG.emit({
        category: "TRANSPORT",
        severity: "warning",
        message: "blob body over the transport body bound; serving the honest error strand",
      });
      throw new Error(
        "zeolite: request body exceeds the transport body bound; streaming uploads need transport streaming support",
      );
    }
    init.body = await b.arrayBuffer();
    return;
  }
  await frameStreamBody(init);
}

function decompressFormat(enc: string): string | null {
  if (enc === "gzip" || enc === "x-gzip") return "gzip";
  if (enc === "deflate") return "deflate";
  const cands = enc === "br" ? ["br", "brotli"] : enc === "zstd" ? ["zstd"] : [];
  for (const c of cands) {
    try {
      new DecompressionStream(c as "gzip");
      return c;
    } catch {
    }
  }
  return null;
}

export function acceptEncodingValue(): string {
  let ae = "gzip, deflate";
  if (decompressFormat("br")) ae += ", br";
  if (decompressFormat("zstd")) ae += ", zstd";
  return ae;
}

export function decodeTransportResponse(resp: Response): Response {
  try {
    const enc = (resp.headers.get("content-encoding") ?? "").trim().toLowerCase();
    const fmt = decompressFormat(enc);
    if (!fmt) return resp;
    if (!resp.body) return resp;
    let stream: ReadableStream<Uint8Array>;
    try {
      stream = resp.body.pipeThrough(new DecompressionStream(fmt as "gzip"));
    } catch {
      return resp;
    }
    const h = new Headers(resp.headers);
    h.delete("content-encoding");
    h.delete("content-length");
    const out = new Response(stream, { status: resp.status, statusText: resp.statusText, headers: h });
    const raw = (resp as Response & { rawHeaders?: unknown }).rawHeaders;
    if (Array.isArray(raw)) {
      (out as Response & { rawHeaders?: unknown }).rawHeaders = (raw as Array<[string, string]>).filter(([k]) => {
        const lk = k.toLowerCase();
        return lk !== "content-encoding" && lk !== "content-length";
      });
    }
    return out;
  } catch {
    return resp;
  }
}

// encodings the epoxy client decodes itself (fork client/src/lib.rs)
export function stripDecodedFraming(resp: Response): Response {
  const enc = resp.headers.get("content-encoding");
  if (enc !== "gzip" && enc !== "br" && enc !== "deflate") return resp;
  const h = new Headers(resp.headers);
  h.delete("content-encoding");
  h.delete("content-length");
  const out = new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers: h });
  const raw = (resp as Response & { rawHeaders?: unknown }).rawHeaders;
  if (Array.isArray(raw)) {
    (out as Response & { rawHeaders?: unknown }).rawHeaders = (raw as Array<[string, string]>).filter(([k]) => {
      const lk = k.toLowerCase();
      return lk !== "content-encoding" && lk !== "content-length";
    });
  }
  return out;
}
