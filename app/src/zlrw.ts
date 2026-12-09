

import { decodeBody, utf8ContentType } from "./headers";
import { DIAG } from "./diag";
import { netLogPush } from "./netlog";
import { raceBoot } from "./lifecycle";
import { JS_BODY_CAP, rewriter } from "./transform";
import { classifyRtype, reqDest } from "./request";

/* #841: the sentinel pass rewrites alias-receiver location reads
   (X.window.location) to [Symbol.for("__zlLocation")], a dispatch key that
   bootstrap/locmap.ts installs on Object.prototype in bootstrapped realms.
   Docwrite'd realms get no bootstrap, so when a rewritten body uses the key,
   prepend a small install of the same getter (plus enumeration hiding) after
   any leading directive prologue. Server-side only: bootstrap.js stays flat. */
const ZL_KEY_INSTALL = "try{(function(){var K=Symbol.for('__zlLocation'),OP=Object.prototype;Object.defineProperty(OP,K,{get:function(){return this===window||this===document?window.__zl||this.location:this.location},set:function(v){if((this===window||this===document)&&window.__zl){window.__zl.href=v;return}this.location=v},configurable:true,enumerable:false});var h=function(a){return a.filter(function(x){return x!==K&&String(x).indexOf('__zl')!==0})},t=function(x){return x===OP||x===window},g=Object.getOwnPropertyNames;Object.defineProperty(Object,'getOwnPropertyNames',{value:function(x){var o=g(x);return t(x)?h(o):o},writable:true,configurable:true});g=Object.getOwnPropertySymbols;Object.defineProperty(Object,'getOwnPropertySymbols',{value:function(x){var o=g(x);return t(x)?h(o):o},writable:true,configurable:true});var r=Reflect.ownKeys;Reflect.ownKeys=function(x){var o=r(x);return t(x)?h(o):o};g=Object.getOwnPropertyDescriptors;Object.defineProperty(Object,'getOwnPropertyDescriptors',{value:function(x){var o=g(x);if(o&&t(x)){delete o[K];for(var k in o)if(String(k).indexOf('__zl')===0)delete o[k]}return o},writable:true,configurable:true})})()}catch(e){}";
const DIRECTIVE_RE = /^\s*(?:'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")\s*;?/;
function prependKeyInstall(out: string): string {
  if (out.indexOf("__zlLocation") < 0) return out;
  let head = "";
  let rest = out;
  for (;;) {
    const m = DIRECTIVE_RE.exec(rest);
    if (!m || m[0].length === 0) break;
    head += m[0];
    rest = rest.slice(m[0].length);
  }
  return head + ZL_KEY_INSTALL + "\n" + rest;
}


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
        out = prependKeyInstall(out);
      } catch { /* fail closed: the input body serves unchanged */ }
      return new Response(out, { status: 200, headers: { "content-type": utf8ContentType("text/javascript"), "cache-control": "no-store" } });
    })().catch((err: unknown) => {
      rowFail(e, url, "sentinel rewrite", 502, err);
      return new Response("zeolite: sentinel rewrite failed: " + String(err), { status: 502, headers: { "content-type": "text/plain" } });
    }),
  );
  return true;
}
