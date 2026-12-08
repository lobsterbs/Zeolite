/// <reference lib="webworker" />
/* #818: rewrite worker pool. Large script bodies rewrite in dedicated
   workers (rewrite-worker.js) instead of on the SW event loop. Sizing:
   one worker per POOL_SPAWN_RATIO concurrent rewrites, hard cap
   POOL_MAX_WORKERS, and a memory governor that budgets each worker's
   wasm copy (pinned allowance; the wasm glue exports no memory handle)
   plus the in-flight body bytes against POOL_MEMORY_BUDGET. Fail-open:
   a missing Worker constructor, a spawn throw, a worker error, a wasm
   init failure or a job timeout rejects the job (or resolves null when
   saturated) and the caller falls back to in-SW rewriting with a DIAG
   row. */
import { DIAG } from "./diag";

export const POOL_MAX_WORKERS = 4;
export const POOL_SPAWN_RATIO = 5;
export const POOL_MAX_INFLIGHT = POOL_MAX_WORKERS * POOL_SPAWN_RATIO;
export const POOL_JOB_TIMEOUT_MS = 30000;
/* Total retained-memory budget for the pool: worker wasm allowances
   plus in-flight body bytes. */
export const POOL_MEMORY_BUDGET = 192 * 1024 * 1024;
/* Pinned per-worker wasm memory allowance (the glue exports no memory
   object, so the governor budgets a fixed allowance per instance). */
export const WORKER_WASM_MEM = 32 * 1024 * 1024;
/* Bodies at or above this size take the pool; smaller ones rewrite
   in-SW, where the postMessage round-trip costs more than the parse. */
export const POOL_MIN_BYTES = 128 * 1024;

export interface PoolJobFlags {
  locationMode: string;
  locationMaxBytes: number;
  originPinningSkip: boolean;
  literalUnescape: boolean;
  evalRewrite: boolean;
  literalSplitOff: boolean;
  antiframeComputed: boolean;
  metaDest: string | null;
}
export interface PoolJob {
  js: string;
  origin: string;
  base: string;
  prefix: string;
  scheme: string;
  key?: string;
  flags: PoolJobFlags;
}
export interface PoolResult {
  out: string;
  events: string;
  globalsFailed: number;
}

interface Rec {
  worker: Worker;
  inFlight: number;
  ready: boolean;
  dead: boolean;
}
interface Pending {
  rec: Rec;
  bytes: number;
  resolve: (r: PoolResult) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

let recs: Rec[] = [];
let jobs = new Map<number, Pending>();
let inFlight = 0;
let inFlightBytes = 0;
let rr = 0;
let nextId = 1;

/* Pure governor: may one more worker join given the retained bytes? */
export function governorAllows(workers: number, retainedBytes: number): boolean {
  return (workers + 1) * WORKER_WASM_MEM + retainedBytes <= POOL_MEMORY_BUDGET;
}

export function poolStats(): { workers: number; ready: number; inFlight: number; inFlightBytes: number } {
  return { workers: recs.length, ready: recs.filter((r) => r.ready && !r.dead).length, inFlight, inFlightBytes };
}

export function spawnWorker(): Rec | null {
  const W = (globalThis as { Worker?: new (url: string, opts?: { type?: string }) => Worker }).Worker;
  if (typeof W !== "function") return null;
  let worker: Worker;
  try {
    worker = new W(new URL("rewrite-worker.js", (self as any).location.href).href, { type: "module" });
  } catch (err) {
    DIAG.emit({ category: "REWRITE", severity: "warning", message: "rewrite worker spawn threw; staying in-SW", technicalReason: String(err) });
    return null;
  }
  const rec: Rec = { worker, inFlight: 0, ready: false, dead: false };
  worker.onmessage = (ev: MessageEvent) => onMsg(rec, ev.data);
  worker.onerror = () => failRec(rec, "worker error event");
  recs.push(rec);
  return rec;
}

function failRec(rec: Rec, why: string): void {
  if (rec.dead) return;
  rec.dead = true;
  DIAG.emit({ category: "REWRITE", severity: "warning", message: "rewrite worker failed; jobs fall back in-SW", technicalReason: why });
  try { rec.worker.terminate(); } catch { /* already gone */ }
  const i = recs.indexOf(rec);
  if (i >= 0) recs.splice(i, 1);
  for (const [id, p] of jobs) {
    if (p.rec !== rec) continue;
    jobs.delete(id);
    clearTimeout(p.timer);
    inFlight--;
    rec.inFlight--;
    inFlightBytes -= p.bytes;
    p.reject(new Error(why));
  }
}

function onMsg(rec: Rec, data: any): void {
  if (!data || typeof data !== "object") return;
  if (data.ready !== undefined) {
    rec.ready = data.ready === true;
    if (data.ready === false) failRec(rec, "wasm init failed: " + String(data.err ?? "unknown"));
    return;
  }
  const p = jobs.get(data.id);
  if (!p || p.rec !== rec) return;
  jobs.delete(data.id);
  clearTimeout(p.timer);
  inFlight--;
  rec.inFlight--;
  inFlightBytes -= p.bytes;
  if (data.err) p.reject(new Error(String(data.err)));
  else p.resolve({ out: String(data.out ?? ""), events: String(data.events ?? ""), globalsFailed: Number(data.globalsFailed ?? -1) });
}

function acquire(): Rec | null {
  if (inFlight >= POOL_MAX_INFLIGHT) return null;
  if ((recs.length === 0 || inFlight >= recs.length * POOL_SPAWN_RATIO) && recs.length < POOL_MAX_WORKERS && governorAllows(recs.length, inFlightBytes)) {
    spawnWorker();
  }
  /* Least-loaded live worker, round-robin start so ties spread. A
     not-yet-ready worker is eligible: the worker queues messages until
     its wasm initializes, so the first job pays init off the SW thread. */
  let best: Rec | null = null;
  for (let k = 0; k < recs.length; k++) {
    const rec = recs[(rr + k) % recs.length];
    if (rec.dead) continue;
    if (best === null || rec.inFlight < best.inFlight) best = rec;
  }
  if (best !== null && recs.length > 0) rr = (recs.indexOf(best) + 1) % recs.length;
  return best;
}

/* Resolves with the rewrite result, resolves null when the pool is
   saturated (caller falls back to in-SW), rejects when the assigned
   worker died (caller also falls back). */
export function poolRewrite(job: PoolJob): Promise<PoolResult | null> {
  const rec = acquire();
  if (rec === null) return Promise.resolve(null);
  const id = nextId++;
  inFlight++;
  rec.inFlight++;
  inFlightBytes += job.js.length;
  return new Promise<PoolResult | null>((resolve, reject) => {
    const timer = setTimeout(() => failRec(rec, "rewrite job timeout"), POOL_JOB_TIMEOUT_MS);
    jobs.set(id, { rec, bytes: job.js.length, resolve: resolve as (r: PoolResult) => void, reject, timer });
    try {
      rec.worker.postMessage({ id, js: job.js, origin: job.origin, base: job.base, prefix: job.prefix, scheme: job.scheme, key: job.key, flags: job.flags });
    } catch (err) {
      clearTimeout(timer);
      jobs.delete(id);
      inFlight--;
      rec.inFlight--;
      inFlightBytes -= job.js.length;
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

/* Test seam: drop every worker and pending job. */
export function resetPoolForTests(): void {
  for (const rec of recs) {
    try { rec.worker.terminate(); } catch { /* already gone */ }
  }
  recs = [];
  for (const [, p] of jobs) clearTimeout(p.timer);
  jobs = new Map();
  inFlight = 0;
  inFlightBytes = 0;
  rr = 0;
}
