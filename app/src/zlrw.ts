/* Issue #789: the /zl-rw/ sentinel-rewrite route, armed at the top of
   the fetch listener in sw.ts (before the stray-load recapture gates and
   handleFetch) because the route is engine-local. The page-side
   docwrite hook (bootstrap/navguard.ts) POSTs each inline or blob:/data:
   script body of a docwrite'd subframe realm here and gets back the body
   with bare top/parent reads renamed to the __zlAnc stand-in (the
   topmost same-origin ancestor, which owns the resolver). A subframe
   realm whose native top is cross-origin (the split shell) cannot read
   top.currentResolve - the read throws SecurityError and the runner
   promise never settles, so the benchmark's magic frame hung forever.
   blob:/data: script srcs never surface as fetch events, hence the
   page-side rewrite at document.write time.

   Fail closed: non-POST answers 404, an over-cap body 413, an unreadable
   body 400, and a missing sentinel export or rewriter failure serves the
   input unchanged - never a hung promise, never a rejected respondWith. */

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

/** Arm the /zl-rw/ route on e when it targets this worker's own origin.
    Returns true when the request was taken (respondWith armed). */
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
