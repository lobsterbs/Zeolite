/// <reference lib="webworker" />

import { siteRules, ruleFor, type SiteRule, type LocationPolicy } from "./siteconfig";
import { queryRoutesEnabled } from "./swstate";
import { recordDocumentLocationReads, resolveLocationPolicy } from "./location-targeting";
import { DIAG } from "./diag";
import { streamAlive, streamDone } from "./streams-alive";
import { charsetFromHeader, makeDecoder, resolveCharset } from "./headers";
import { docKind, scriptBody } from "./transit";
import { traceDecision, tracingEnabled } from "./tracing";
import { bscframeDoc, initScript, initSplicePoint, vPath } from "./pageload";
import { buildQueryHandleUrl, cleanCommitTail, currentPrefix, NAVH_TTL_MS } from "./codec";
import * as rewriterWasm from "./rewriter_wasm/rewriter_wasm.js";
import { sriScanner } from "./sri";
import { importmapScanner } from "./importmaps";
import { poolRewrite, POOL_MIN_BYTES } from "./rewrite-pool";


const BASE_HANDLE_TTL_MS = 15 * NAVH_TTL_MS;

/** SW-side state seam (issue #86). */
export interface TransformDeps {
  
  routeReady: () => Promise<void>;
  
  routeKey: () => string | null;
  /** Active fingerprint profile script, null when none. */
  fpScript: () => string | null;
  
  siteScript: (base: string) => Promise<string | null>;
  /** Records a transport-level degradation reason (engineDegraded). */
  setDegraded: (reason: string) => void;
  /** Lazy-images host toggle: inject loading=lazy on <img> tags. */
  lazyImages: () => boolean;
}

let deps: TransformDeps | null = null;


export function initTransform(d: TransformDeps): void {
  deps = d;
}


export const PUMP_YIELD_CHUNKS = 256;
export const PUMP_YIELD_MS = 8;


export function yieldToEventLoop(): Promise<void> {
  const sched = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  if (sched && typeof sched.yield === "function") return sched.yield();
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Per-pump yield tracker: call once per pumped chunk. */
export function makePumpYield(): () => Promise<void> {
  let chunks = 0;
  let last = performance.now();
  return async () => {
    chunks++;
    const now = performance.now();
    if (chunks >= PUMP_YIELD_CHUNKS || now - last >= PUMP_YIELD_MS) {
      chunks = 0;
      await yieldToEventLoop();
      last = performance.now();
    }
  };
}

/* ---- Streaming rewriter wiring ------------------------------------- */

interface JsRewriter {
  set_location_policy?(mode: string, maxBytes: number): void;
  rewrite_script?(source: string): string;
  take_location_events?(): string;
  free?(): void;
  process(chunk: string): string;
  finish(): string;
  add_injection(path: string): void;
  set_blocked_hosts(hosts: string[]): void;
  set_lazy_images(): void;
  /* #529: opt-in token-level decision tracing (see tracing.ts). */
  set_trace?(on: boolean): void;
  take_trace?(): string;
  
  set_origin_pinning_skip?(on: boolean): void;
  
  set_literal_unescape?(on: boolean): void;
  
  set_eval_rewrite?(on: boolean): void;
  
  set_frame_globals?(on: boolean): void;
  
  set_literal_split?(on: boolean): void;
  
  set_antiframe_computed?(on: boolean): void;
  
  set_prefetch_collect?(on: boolean): void;
  
  take_prefetch_urls?(): string;
}
interface JsCssRewriter {
  process(chunk: string): string;
  finish(): string;
}
interface RewriterMod {
  JsRewriter: new (origin: string, base: string, prefix: string, scheme: string, key?: string) => JsRewriter;
  JsCssRewriter: new (origin: string, base: string, prefix: string, scheme: string, key?: string) => JsCssRewriter;
  rewriteCss(css: string, origin: string, base: string, prefix: string, scheme: string, key?: string): string;
  
  rewriteJsBody(js: string, origin: string, base: string, prefix: string, scheme: string, key?: string): string;
  
  hasOriginPinningRegex?(js: string): boolean;
  
  setImportMetaDest?(dest: string | null): void;
  
  rewriteGlobalsSentinel?(js: string): string;
  
  globalsStats?(): string;
  
  default(path?: unknown): Promise<unknown>;
}

function destOriginOf(u: string): string | null {
  try {
    const x = new URL(u);
    return x.protocol === "https:" || x.protocol === "http:" ? x.origin : null;
  } catch {
    return null;
  }
}


function callSetImportMetaDest(mod: RewriterMod, dest: string | null): boolean {
  try {
    if (typeof mod.setImportMetaDest !== "function") return false;
    mod.setImportMetaDest(dest);
    return true;
  } catch {
    return false;
  }
}

let rewriterMod: Promise<RewriterMod> | null = null;
export function rewriter(): Promise<RewriterMod> {
  if (!rewriterMod) {
    const p = (async () => {
      const mod = rewriterWasm as unknown as RewriterMod;
      
      
      
      if (typeof mod.default === "function") {
        await mod.default(new URL("rewriter_wasm_bg.wasm", self.location.href));
      }
      return mod;
    })().catch((err) => {
      
      deps?.setDegraded("rewriter wasm: " + String(err));
      rewriterMod = null; // allow retry on next response
      DIAG.emit({
        category: "REWRITE",
        severity: "error",
        message: "rewriter wasm init failed",
        technicalReason: String(err),
      });
      throw err;
    });
    
    p.catch(() => {});
    rewriterMod = p;
  }
  return rewriterMod;
}


let preludeCache: string | null = null;
export async function workerPrelude(): Promise<string> {
  if (preludeCache === null) {
    const r = await fetch(new URL("worker-prelude.js", self.location.href).href);
    
    if (!r.ok) throw new Error("worker prelude asset unavailable: HTTP " + r.status);
    preludeCache = await r.text();
  }
  return preludeCache;
}

export function isHtml(resp: Response): boolean {
  
  return docKind(resp.headers.get("content-type") ?? "") === "html";
}
export function isCss(resp: Response): boolean {
  return docKind(resp.headers.get("content-type") ?? "") === "css";
}
export function isJs(resp: Response, dest = ""): boolean {
  return scriptBody(resp.headers.get("content-type") ?? "", dest);
}

/** Concatenate held byte chunks (stream-head sniffing). */
function cat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((a, c) => a + c.length, 0));
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}


export function rawFrom(
  head: Uint8Array | undefined,
  reader: ReadableStreamDefaultReader<Uint8Array>,
  base = "",
): ReadableStream<Uint8Array> {
  
  let cancelled = false;
  return new ReadableStream<Uint8Array>({
    async start(c) {
      streamAlive(base); 
      try {
        if (head) c.enqueue(head);
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) c.enqueue(value);
        }
        c.close();
      } catch (e) {
        
        if (!cancelled) throw e;
      } finally {
        streamDone(base);
      }
    },
    async cancel() {
      cancelled = true;
      try {
        await reader.cancel();
      } catch {
        /* already gone */
      }
    },
  });
}


export function rewriteStream(
  body: ReadableStream<Uint8Array> | ReadableStreamDefaultReader<Uint8Array>,
  base: string,
  rule: SiteRule,
  csInject: string[],
  contentType: string,
  onDone?: () => void,
  
  injectInit = true,
  
  onSri?: (abs: string, integrity: string) => void,
  
  onImportmap?: (body: string) => void,
  
  onVbase?: (vbase: string) => void,
  
  traceId?: string,
  
  cosmeticStyle = "",
  
  ancPath?: string,
  
  onPrefetch?: (items: Array<[string, string]>) => void,
  
  frame = false,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const modP = rewriter();
  
  
  let upstream: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let cancelled = false;
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      streamAlive(base); 
      try {
        
        await deps!.routeReady();
        
        
        
        
        const init = injectInit ? initScript(base, deps!.fpScript() ?? (await deps!.siteScript(base)), rule.locationOrigin, rule.evalShim, (rule.evalShim === "on" || rule.evalShimProxy === "on") && bscframeDoc(base) ? "on" : "off", queryRoutesEnabled(), rule.evalShimRenamer, rule.evalRewrite, rule.evalRewrite === "on" && bscframeDoc(base) ? "on" : "off", rule.perfStack ?? "off", ancPath, rule.rawFrame) + cosmeticStyle : "";
        
        const sriScan = onSri && injectInit && /html/i.test(contentType) ? sriScanner(base, onSri) : null;
        
        const mapScan = onImportmap && injectInit && /html/i.test(contentType) ? importmapScanner(onImportmap) : null;
        const emit = (out: string) => {
          if (out) controller.enqueue(encoder.encode(out));
        };
        const reader = body instanceof ReadableStream ? body.getReader() : body;
        upstream = reader;
        
        
        
        const mod = await modP;
        const rw = new mod.JsRewriter(self.location.origin, base, currentPrefix(), "b64u", deps!.routeKey() ?? undefined); // scheme fixed since #32 (mirror removed)
        configureLocation(rw, resolveLocationPolicy(base, rule), frame);
        
        const metaDest = rule.importMetaOrigin === "virtual" ? destOriginOf(base) : null;
        
        const drainPrefetch = (): void => {
          if (!onPrefetch) return;
          const raw = rw.take_prefetch_urls?.();
          if (!raw || raw === "[]") return;
          try {
            const items = JSON.parse(raw) as unknown;
            if (Array.isArray(items) && items.length) onPrefetch(items as Array<[string, string]>);
          } catch { /* a prefetch drain never breaks the stream */ }
        };
        if (onPrefetch) rw.set_prefetch_collect?.(true);
        const proc = (s: string): string => {
          const armed = callSetImportMetaDest(mod, metaDest);
          try { const out = rw.process(s); drainPrefetch(); return out; } finally { if (armed) callSetImportMetaDest(mod, null); }
        };
        const fin = (): string => {
          const armed = callSetImportMetaDest(mod, metaDest);
          try { const out = rw.finish(); drainPrefetch(); return out; } finally { if (armed) callSetImportMetaDest(mod, null); }
        };
        
        if (originPinningRelaxed(base)) rw.set_origin_pinning_skip?.(false);
        
        if (rule.literalUnescape === "on") rw.set_literal_unescape?.(true);
        
        if (rule.evalRewrite === "on") rw.set_eval_rewrite?.(true);
        
        if (rule.literalSplit === "off") rw.set_literal_split?.(false);
        
        if (rule.antiframeComputed === "on") rw.set_antiframe_computed?.(true);
        
        if (tracingEnabled()) rw.set_trace?.(true);
        for (const path of rule.inject ?? []) rw.add_injection(path);
        
        let lastVbase: string | null = null;
        const drainBase = (): string | null => {
          const b = (rw as unknown as { take_base?: () => string | undefined }).take_base?.();
          if (!b || b === lastVbase) return null;
          lastVbase = b;
          const vb = vPath(b);
          if (vb && onVbase) onVbase(vb);
          return b;
        };
        
        let pendingBaseHandle: string | null = null;
        const emitOut = (out: string): string => {
          const fresh = drainBase();
          if (fresh !== null) {
            
            const clean = queryRoutesEnabled() ? cleanCommitTail(fresh) : null;
            const handle = clean ?? buildQueryHandleUrl(fresh, BASE_HANDLE_TTL_MS);
            if (handle !== null) pendingBaseHandle = handle;
          }
          if (pendingBaseHandle === null) return out;
          const tagAt = out.search(/<base[\s>\/]/i);
          if (tagAt < 0) return out;
          const tagEnd = out.indexOf(">", tagAt);
          if (tagEnd < 0 || tagEnd - tagAt > 4096) return out;
          const tag = out.slice(tagAt, tagEnd + 1);
          const href = tag.match(/[\s"']href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
          if (href === null || href.index === undefined) return out;
          const eq = href[0].indexOf("=");
          const esc = pendingBaseHandle.replace(/&/g, "&amp;");
          const tagNew =
            tag.slice(0, href.index) +
            href[0].slice(0, eq + 1) + '"' + esc + '"' +
            tag.slice(href.index + href[0].length);
          pendingBaseHandle = null;
          return out.slice(0, tagAt) + tagNew + out.slice(tagEnd + 1);
        };
        if (rule.block?.length) rw.set_blocked_hosts(rule.block);
        if (deps!.lazyImages()) rw.set_lazy_images();
        for (const u of csInject) rw.add_injection(u);
        
        const headerLabel = charsetFromHeader(contentType);
        let decoder: TextDecoder | null = null;
        let held: Uint8Array[] = [];
        let heldLen = 0;
        let head = "";
        let injected = false;
        
        const pumpYield = makePumpYield();
        const splice = (at: number) => {
          emit(emitOut(proc(head.slice(0, at))));
          controller.enqueue(encoder.encode(init));
          emit(emitOut(proc(head.slice(at))));
          head = "";
          injected = true;
        };
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            
            let rest = decoder === null ? "" : decoder.decode();
            if (rest) sriScan?.feed(rest); mapScan?.feed(rest);
            if (!injected) {
              if (decoder === null) {
                decoder = makeDecoder(resolveCharset(contentType, cat(held), true));
                head = decoder.decode(cat(held), { stream: true });
                
                sriScan?.feed(head); mapScan?.feed(head);
                held = [];
                rest = decoder.decode();
              } else {
                head += rest;
                rest = "";
              }
              splice(initSplicePoint(head, true) ?? 0);
            }
            if (rest) emit(emitOut(proc(rest)));
            const tail = emitOut(fin());
            reportLocation(rw, base);
            drainBase();
            
            if (tracingEnabled()) {
              const decisions = rw.take_trace?.();
              if (decisions && decisions !== "[]") {
                try {
                  for (const d of JSON.parse(decisions) as Array<{ pass: string; decision: string; n: number }>) {
                    traceDecision({ subsystem: "rewriter", rule: d.pass, original: d.decision, result: "count=" + d.n, traceId });
                  }
                } catch { /* never break the stream over a trace */ }
              }
            }
            if (tail) controller.enqueue(encoder.encode(tail));
            controller.close();
            onDone?.();
            return;
          }
          
          await pumpYield();
          if (injected) {
            const t = decoder!.decode(value, { stream: true });
            sriScan?.feed(t); mapScan?.feed(t);
            emit(emitOut(proc(t)));
            reportLocation(rw, base);
            drainBase();
            continue;
          }
          if (decoder !== null) {
            { const t = decoder.decode(value, { stream: true }); sriScan?.feed(t); mapScan?.feed(t); head += t; }
          } else {
            held.push(value);
            heldLen += value.length;
            
            if (heldLen < (headerLabel ? 3 : 1024)) continue;
            decoder = makeDecoder(resolveCharset(contentType, cat(held), true));
            { const t = decoder.decode(cat(held), { stream: true }); sriScan?.feed(t); mapScan?.feed(t); head += t; }
            held = [];
          }
          const at = initSplicePoint(head);
          if (at !== null) splice(at);
          else if (head.length > 2048) splice(0);
        }
      } catch (e) {
        
        if (!cancelled) {
          DIAG.emit({
            category: "REWRITE",
            severity: "error",
            message: "html rewrite stream failed",
            technicalReason: String(e),
            url: base,
          });
          controller.error(e);
        }
      } finally {
        streamDone(base); // #99: every exit path settles the stream
      }
    },
    async cancel() {
      
      cancelled = true;
      try {
        await (upstream ?? body).cancel();
      } catch {
        /* already gone */
      }
    },
  });
}


export function cssRewriteStream(
  body: ReadableStream<Uint8Array>,
  base: string,
  contentType: string,
  onDone?: () => void,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const modP = rewriter();
  
  let upstream: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let cancelled = false;
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      streamAlive(base); 
      try {
        const mod = await modP;
        const rw = new mod.JsCssRewriter(self.location.origin, base, currentPrefix(), "b64u", deps!.routeKey() ?? undefined); // scheme fixed since #32 (mirror removed)
        const reader = body.getReader();
        upstream = reader;
        const emit = (out: string) => {
          if (out) controller.enqueue(encoder.encode(out));
        };
        const headerLabel = charsetFromHeader(contentType);
        
        let decoder: TextDecoder | null = null;
        let held: Uint8Array[] = [];
        let heldLen = 0;
        /* #682: event-loop yield tracker for the pump below. */
        const pumpYield = makePumpYield();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            let text = "";
            if (decoder === null) {
              decoder = makeDecoder(resolveCharset(contentType, cat(held), false));
              text = decoder.decode(cat(held), { stream: true });
              held = [];
            }
            
            text += decoder.decode();
            if (text) emit(rw.process(text));
            const tail = rw.finish();
            if (tail) controller.enqueue(encoder.encode(tail));
            controller.close();
            onDone?.();
            return;
          }
          /* #682: yield between chunks (see rewriteStream). */
          await pumpYield();
          if (decoder !== null) {
            emit(rw.process(decoder.decode(value, { stream: true })));
            continue;
          }
          held.push(value);
          heldLen += value.length;
          if (heldLen < (headerLabel ? 3 : 64)) continue; 
          decoder = makeDecoder(resolveCharset(contentType, cat(held), false));
          emit(rw.process(decoder.decode(cat(held), { stream: true })));
          held = [];
        }
      } catch (e) {
        /* #201: a cancel race is teardown, not failure. */
        if (!cancelled) {
          DIAG.emit({
            category: "REWRITE",
            severity: "error",
            message: "css rewrite stream failed",
            technicalReason: String(e),
            url: base,
          });
          controller.error(e);
        }
      } finally {
        streamDone(base); // #99: every exit path settles the stream
      }
    },
    async cancel() {
      
      cancelled = true;
      try {
        await (upstream ?? body).cancel();
      } catch {
        /* already gone */
      }
    },
  });
}


export function prewarmRewriter(): Promise<void> {
  
  return rewriter().then(() => undefined, () => undefined);
}



let lastGlobalsFailed = 0;

function reportGlobalsFailed(failed: number): void {
  if (!Number.isFinite(failed) || failed <= lastGlobalsFailed) return;
  lastGlobalsFailed = failed;
  DIAG.emit({
    category: "REWRITE",
    severity: "warning",
    message: "js globals pass parse failures: " + String(failed),
  });
}
function reportGlobals(mod: RewriterMod): void {
  if (typeof mod.globalsStats !== "function") return;
  try {
    reportGlobalsFailed(Number(mod.globalsStats().split(",")[1]));
  } catch {
    return;
  }
}


function configureLocation(rw: JsRewriter, policy: LocationPolicy, frame = false): boolean {
  if (!rw.set_location_policy) {
    if (policy.mode !== "legacy") DIAG.emit({ category: "REWRITE", severity: "warning", message: "location policy unsupported by loaded rewriter" });
    return false;
  }
  rw.set_location_policy(policy.mode, policy.maxBytes);
  if (frame && rw.set_frame_globals) rw.set_frame_globals(true);
  return true;
}

function reportLocationEvents(events: string | undefined, owner?: string): void {
  if (!events) return;
  
  const counts = new Map<string, number>();
  for (const reason of events.split(",").slice(0, 32)) {
    if (["disabled", "size-cap", "no-candidate", "no-reads", "parse-failure", "rewritten"].includes(reason))
      counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  if (counts.size) DIAG.emit({ category: "REWRITE", severity: "info", message: "location pass: " + [...counts].map(([k, n]) => k + "=" + n).join(", ") });
  
  if (owner && (counts.get("rewritten") ?? 0) > 0) recordDocumentLocationReads(owner);
}

function reportLocation(rw: JsRewriter, owner?: string): void {
  reportLocationEvents(rw.take_location_events?.(), owner);
}


const ORIGIN_PINNING_RELAX_HOSTS = new Set(["accounts.google.com"]);
export function originPinningRelaxed(pageBase: string | undefined | null): boolean {
  if (!pageBase) return false;
  try {
    return ORIGIN_PINNING_RELAX_HOSTS.has(new URL(pageBase).hostname);
  } catch {
    return false;
  }
}


const RECAPTCHA_RELEASE_SCRIPT_RE =
  /^https:\/\/www\.(?:gstatic\.com|google\.com|recaptcha\.net)\/recaptcha\/releases\/[\w-]+\/recaptcha__[\w-]+\.js$/;
export function recaptchaReleaseScript(url: string | undefined | null): boolean {
  if (!url) return false;
  try {
    return RECAPTCHA_RELEASE_SCRIPT_RE.test(new URL(url).href);
  } catch {
    return false;
  }
}

export async function rewriteJsBody(js: string, base: string, pageBase?: string, relaxPinnedLiteral = false, frame = false): Promise<string> {
  const mod = await rewriter();
  
  
  const ownerRule = pageBase ? ruleFor(await siteRules(), pageBase) : {};
  const policy = resolveLocationPolicy(pageBase, ownerRule);
  
  const sentinel = ownerRule.evalRewrite === "on" && !!pageBase && bscframeDoc(pageBase);
  
  const metaDest = ownerRule.importMetaOrigin === "virtual" ? destOriginOf(pageBase ?? base) : null;
  const withMetaDest = <T>(fn: () => T): T => {
    const armed = callSetImportMetaDest(mod, metaDest);
    try { return fn(); } finally { if (armed) callSetImportMetaDest(mod, null); }
  };
  
  if (js.length >= POOL_MIN_BYTES) {
    const pooled = await poolRewrite({
      js,
      origin: self.location.origin,
      base,
      prefix: currentPrefix(),
      scheme: "b64u",
      key: deps!.routeKey() ?? undefined,
      flags: {
        locationMode: policy.mode,
        locationMaxBytes: policy.maxBytes,
        frameGlobals: frame,
        originPinningSkip: originPinningRelaxed(pageBase) || relaxPinnedLiteral,
        literalUnescape: ownerRule.literalUnescape === "on",
        evalRewrite: ownerRule.evalRewrite === "on",
        literalSplitOff: ownerRule.literalSplit === "off",
        antiframeComputed: ownerRule.antiframeComputed === "on",
        metaDest,
      },
    }).catch((err) => {
      DIAG.emit({ category: "REWRITE", severity: "warning", message: "pooled rewrite failed; fell back to in-SW rewrite", technicalReason: String(err) });
      return null;
    });
    if (pooled) {
      reportLocationEvents(pooled.events, pageBase);
      if (pooled.globalsFailed >= 0) reportGlobalsFailed(pooled.globalsFailed);
      let out = pooled.out;
      
      if (sentinel && typeof mod.rewriteGlobalsSentinel === "function") {
        try { out = mod.rewriteGlobalsSentinel(out); } catch { /* frame-mode body serves */ }
      }
      return out;
    }
  }
  const rw = new mod.JsRewriter(self.location.origin, base, currentPrefix(), "b64u", deps!.routeKey() ?? undefined);
  
  if (originPinningRelaxed(pageBase) || relaxPinnedLiteral) rw.set_origin_pinning_skip?.(false);
  
  if (ownerRule.literalUnescape === "on") rw.set_literal_unescape?.(true);
  
  if (ownerRule.evalRewrite === "on") rw.set_eval_rewrite?.(true);
  
  if (ownerRule.literalSplit === "off") rw.set_literal_split?.(false);
  
  if (ownerRule.antiframeComputed === "on") rw.set_antiframe_computed?.(true);
  try {
    const rs = rw.rewrite_script;
    let out: string;
    if (configureLocation(rw, policy, frame) && rs) {
      out = withMetaDest(() => rs.call(rw, js));
      reportLocation(rw, pageBase);
    } else if (policy.mode !== "legacy") {
      
      
      out = js;
    } else {
      out = withMetaDest(() => mod.rewriteJsBody(js, self.location.origin, base, currentPrefix(), "b64u", deps!.routeKey() ?? undefined));
      reportGlobals(mod);
    }
    
    if (sentinel && typeof mod.rewriteGlobalsSentinel === "function") {
      try { out = mod.rewriteGlobalsSentinel(out); } catch { /* frame-mode body serves */ }
    }
    return out;
  } finally { rw.free?.(); }
}


export const JS_BODY_CAP = 8 * 1024 * 1024;

export type BoundedBody =
  | { over: false; bytes: Uint8Array }
  | { over: true; head: Uint8Array[]; rest: ReadableStream<Uint8Array> };


export async function boundedBody(body: ReadableStream<Uint8Array> | null): Promise<BoundedBody> {
  if (!body) return { over: false, bytes: new Uint8Array(0) };
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  
  const pumpYield = makePumpYield();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      const bytes = new Uint8Array(total);
      let at = 0;
      for (const p of parts) {
        bytes.set(p, at);
        at += p.byteLength;
      }
      return { over: false, bytes };
    }
    if (value) {
      parts.push(value);
      total += value.byteLength;
    }
    await pumpYield();
    if (total > JS_BODY_CAP) {
      const rest = new ReadableStream<Uint8Array>({
        async pull(c) {
          const r = await reader.read();
          if (r.done) c.close();
          else c.enqueue(r.value);
        },
        cancel: (reason) => {
          void reader.cancel(reason);
        },
      });
      return { over: true, head: parts, rest };
    }
  }
}


export function passthroughStream(
  first: Uint8Array | null,
  head: Uint8Array[],
  rest: ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
  const rd = rest.getReader();
  const queue = first ? [first, ...head] : head.slice();
  
  streamAlive();
  return new ReadableStream<Uint8Array>({
    async pull(c) {
      if (queue.length) {
        c.enqueue(queue.shift()!);
        return;
      }
      try {
        const { done, value } = await rd.read();
        if (done) {
          streamDone();
          c.close();
        } else c.enqueue(value);
      } catch (err) {
        streamDone();
        throw err;
      }
    },
    async cancel(reason) {
      try { await rd.cancel(reason); }
      finally { streamDone(); }
    },
  });
}


export async function scriptPinsOrigins(js: string): Promise<boolean> {
  const mod = await rewriter();
  if (typeof mod.hasOriginPinningRegex !== "function") return false;
  try {
    return !!mod.hasOriginPinningRegex(js);
  } catch {
    return false;
  }
}

