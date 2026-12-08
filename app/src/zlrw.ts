

import { decodeBody, utf8ContentType } from "./headers";
import { DIAG } from "./diag";
import { netLogPush } from "./netlog";
import { raceBoot } from "./lifecycle";
import { JS_BODY_CAP, rewriter } from "./transform";
import { classifyRtype, reqDest } from "./request";

function rowFail(e: FetchEvent, url: URL, stage: string, status: number, err: unknown): void {
  const traceId = DIAG.trace(e.resultingClientId || e.clientId);
  netLogPush({
    method: e.request.method,
    traceId,
    path: url.pathname + url.search,
    dest: url.href,
    status,
    rtype: classifyRtype(reqDest(e.request), ""),
    ms: 0,
    bytes: -1,
    err: String(err),
    verdict: "engine: pre-dispatch failure: " + stage,
  });
}


export function zlRwArm(e: FetchEvent, boot: Promise<void> | null): boolean {
  let url: URL;
  try {
    url = new URL(e.request.url);
  } catch {
    return false;
  }
  if (url.origin !== self.location.origin || url.pathname !== "/zl-rw/") return false;
  e.respondWith(
    (async () => {
      if (e.request.method !== "POST") {
        rowFail(e, url, "sentinel rewrite", 404, "POST only");
        return new Response("zeolite: sentinel rewrite requires POST", { status: 404, headers: { "content-type": "text/plain" } });
      }
      if (boot) await raceBoot(boot, "sentinel rewrite");
      let text: string;
      try {
        const buf = await e.request.arrayBuffer();
        if (buf.byteLength > JS_BODY_CAP) {
          return new Response("zeolite: sentinel rewrite body over cap", { status: 413, headers: { "content-type": "text/plain" } });
        }
        text = decodeBody(buf, e.request.headers.get("content-type") ?? "");
      } catch (err) {
        rowFail(e, url, "sentinel rewrite body", 400, err);
        return new Response("zeolite: sentinel rewrite body unreadable", { status: 400, headers: { "content-type": "text/plain" } });
      }
      let out = text;
      try {
        const mod = await rewriter();
        if (typeof mod.rewriteGlobalsSentinel === "function") out = mod.rewriteGlobalsSentinel(text);
      } catch { /* fail closed: the input body serves unchanged */ }
      return new Response(out, { status: 200, headers: { "content-type": utf8ContentType("text/javascript"), "cache-control": "no-store" } });
    })().catch((err: unknown) => {
      rowFail(e, url, "sentinel rewrite", 502, err);
      return new Response("zeolite: sentinel rewrite failed: " + String(err), { status: 502, headers: { "content-type": "text/plain" } });
    }),
  );
  return true;
}
