/* #745 follow-up: frame an unannounced stream body on the default
   wisp path. The request.ts choke point buffers stream bodies only when
   a relay/wisp-alt route is possible; on the default path the vendored
   request received the one-shot stream with no content-length and sent
   it bodyless/chunked-open, so length-requiring upstreams (the x.com
   guest activate.json boot call) waited forever and the page reloaded
   in a loop. Buffering the stream here and setting content-length lets
   the artifact frame the body; over the bound the legacy one-shot
   shape is kept. Leaf module on purpose: request.ts and transport.ts
   both import it without a cycle. */

/** Rebuild a one-shot stream from an already-read prefix plus the live
    reader (the overflowing chunk included), preserving the legacy
    pass-through shape for over-bound bodies. */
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
        /* the stream is already gone */
      }
    },
  });
}

/** #745 follow-up: buffer a content-length-less ReadableStream body in
    place (bounded by TRANSPORT_BODY_BOUND) and set content-length so
    the vendored request can frame it. Announced bodies, non-stream
    bodies and absent bodies pass through untouched. Over the bound the
    stream keeps its one-shot shape via prefixStream and no content-
    length is invented. Exported for the transport-body-frame tests. */
export async function frameStreamBody(init: { headers?: HeadersInit | null; body?: BodyInit | null }): Promise<void> {
  const b = init.body;
  if (!(b instanceof ReadableStream)) return;
  const headers = init.headers instanceof Headers ? init.headers : new Headers(init.headers ?? undefined);
  init.headers = headers;
  if (headers.get("content-length") != null) return; /* announced bodies keep their shape */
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
      /* the stream is already gone */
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

/* #556 + #745 follow-up: the one transport-proven request-body shape.

   The vendored wasm artifact refuses File/Blob bodies (its socket
   plumbing throws) and full-buffers whatever it does carry into the
   wasm heap; measured through the engine, an 8 MiB body rides while
   a 16 MiB body kills the renderer process. Every wisp dispatch
   therefore materializes a Blob/File body as ONE bounded ArrayBuffer
   copy before the artifact sees it, and fails honestly over the
   bound instead of crashing the renderer.

   The relay path (#556 relay follow-up) is exempt by design: a
   File body crosses the registered relay port by structured clone
   and the embedder carries it upstream with its own stack, so the
   spool cap (not this bound) governs relayed uploads. Leaf module on
   purpose: request.ts and transport.ts both import it without a
   cycle. */

import { DIAG } from "./diag";

/** Measured ceiling for one request body through the vendored
    artifact (16 MiB kills the renderer, 8 MiB rides). */
export const TRANSPORT_BODY_BOUND = 8 * 1024 * 1024;

/** #556 + #745 follow-up: prepare init.body in place for the vendored
    artifact. A Blob/File body becomes ONE bounded ArrayBuffer copy
    under TRANSPORT_BODY_BOUND (honest error over it); a ReadableStream
    body without a content-length is framed by frameStreamBody so the
    default wisp path no longer sends it bodyless. String, ArrayBuffer
    and absent bodies pass through untouched. Exported for the
    replay-body regression tests. */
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
