/// <reference lib="webworker" />
/* #818: dedicated rewrite worker. The service worker ships byte-heavy
   script bodies here so the oxc AST pass runs off the SW event loop;
   the worker instantiates its own copy of the wasm rewriter and answers
   jobs with { id, out, events, globalsFailed } (or { id, err }). The
   pool in rewrite-pool.ts owns the lifecycle; this file only speaks the
   message protocol. Built as its own ESM bundle (dist/rewrite-worker.js)
   so the wasm binary resolves next to the worker script URL. */
import * as rewriterWasm from "./rewriter_wasm/rewriter_wasm.js";

interface JobFlags {
  locationMode: string;
  locationMaxBytes: number;
  originPinningSkip: boolean;
  literalUnescape: boolean;
  evalRewrite: boolean;
  literalSplitOff: boolean;
  antiframeComputed: boolean;
  metaDest: string | null;
}
interface Job {
  id: number;
  js: string;
  origin: string;
  base: string;
  prefix: string;
  scheme: string;
  key?: string;
  flags: JobFlags;
}

interface RewriterMod {
  JsRewriter: new (origin: string, base: string, prefix: string, scheme: string, key?: string) => any;
  rewriteJsBody(js: string, origin: string, base: string, prefix: string, scheme: string, key?: string): string;
  setImportMetaDest?(dest: string | null): void;
  globalsStats?(): string;
  default(path?: unknown): Promise<unknown>;
}

const modP: Promise<RewriterMod> = (async () => {
  const mod = rewriterWasm as unknown as RewriterMod;
  if (typeof mod.default === "function") {
    await mod.default(new URL("rewriter_wasm_bg.wasm", (self as any).location.href));
  }
  return mod;
})();

function post(msg: unknown): void {
  (self as any).postMessage(msg);
}

async function run(job: Job): Promise<void> {
  const mod = await modP;
  try {
    const f = job.flags;
    const rw = new mod.JsRewriter(job.origin, job.base, job.prefix, job.scheme, job.key);
    const armMeta = typeof mod.setImportMetaDest === "function";
    if (armMeta) mod.setImportMetaDest!(f.metaDest);
    let out: string;
    let events = "";
    let globalsFailed = -1;
    try {
      /* Mirrors the in-SW rewriteJsBody branch exactly: the instance
         path when the location-policy setter exists, the fail-closed
         verbatim serve for a non-legacy policy an old rewriter cannot
         honor, and the one-shot module pass for legacy. */
      const hasPolicy = typeof rw.set_location_policy === "function" && typeof rw.rewrite_script === "function";
      if (hasPolicy) {
        rw.set_location_policy(f.locationMode, f.locationMaxBytes);
        if (f.originPinningSkip) rw.set_origin_pinning_skip?.(false);
        if (f.literalUnescape) rw.set_literal_unescape?.(true);
        if (f.evalRewrite) rw.set_eval_rewrite?.(true);
        if (f.literalSplitOff) rw.set_literal_split?.(false);
        if (f.antiframeComputed) rw.set_antiframe_computed?.(true);
        out = rw.rewrite_script(job.js);
        events = typeof rw.take_location_events === "function" ? String(rw.take_location_events() ?? "") : "";
      } else if (f.locationMode !== "legacy") {
        out = job.js;
      } else {
        out = mod.rewriteJsBody(job.js, job.origin, job.base, job.prefix, job.scheme, job.key);
        if (typeof mod.globalsStats === "function") {
          try { globalsFailed = Number(mod.globalsStats().split(",")[1]); } catch { globalsFailed = -1; }
        }
      }
    } finally {
      if (armMeta) mod.setImportMetaDest!(null);
      rw.free?.();
    }
    post({ id: job.id, out, events, globalsFailed });
  } catch (err) {
    post({ id: job.id, err: String(err) });
  }
}

(self as any).onmessage = (ev: MessageEvent) => {
  const job = ev.data as Job;
  if (!job || typeof job.id !== "number") return;
  void run(job);
};

modP.then(
  () => post({ ready: true }),
  (err) => post({ ready: false, err: String(err) }),
);
