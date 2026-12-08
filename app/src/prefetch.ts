/// <reference lib="webworker" />
/* #819: speculative subresource prefetch during HTML streaming. The
   wasm rewriter emits engine-route URLs as it rewrites a document; the
   serve seam drains them per chunk through a per-document sink that
   bounds concurrency and bytes, and hands each admitted route to a
   dispatch callback (wired in request.ts) that applies the block and
   credential gates and drives the normal fetch pipeline, so the
   prefetched copy lands in the page cache shaped exactly like a real
   request's. */

export const PREFETCH_MAX_INFLIGHT_PER_DOC = 8;
export const PREFETCH_MAX_INFLIGHT_GLOBAL = 24;
export const PREFETCH_DOC_BYTE_CAP = 8 * 1024 * 1024;

/* Global in-flight counter shared by every document sink: a burst of
   tabs must not open an unbounded number of upstream connections. */
let globalInFlight = 0;

export interface PrefetchDispatch {
  (routeUrl: string, destKind: string, sink: PrefetchSink): void;
}

export class PrefetchSink {
  private inFlight = 0;
  private bytes = 0;
  private closed = false;
  constructor(
    readonly docUrl: string,
    private readonly dispatch: PrefetchDispatch,
    private readonly maxInFlight: number = PREFETCH_MAX_INFLIGHT_PER_DOC,
    private readonly byteCap: number = PREFETCH_DOC_BYTE_CAP,
  ) {}
  /* Drain one batch of [routeUrl, destKind] pairs from the rewriter.
     Stops at the first cap hit; the rest of the batch is dropped (the
     rewriter does not re-emit, so dropping is the bound). */
  push(items: Array<[string, string]>): void {
    for (const it of items) {
      if (this.full()) return;
      this.inFlight++;
      globalInFlight++;
      try {
        this.dispatch(it[0], it[1], this);
      } catch {
        this.release();
      }
    }
  }
  /* True when this document (or the worker globally) admits no further
     prefetches. */
  full(): boolean {
    return this.closed || this.inFlight >= this.maxInFlight || this.bytes > this.byteCap || globalInFlight >= PREFETCH_MAX_INFLIGHT_GLOBAL;
  }
  /* Account response-header bytes against the per-document cap. */
  reportBytes(n: number): void {
    if (Number.isFinite(n) && n > 0) this.bytes += n;
    if (this.bytes > this.byteCap) this.closed = true;
  }
  /* The dispatcher calls this exactly once when its pipeline settles. */
  release(): void {
    this.inFlight--;
    globalInFlight--;
  }
}

export function makePrefetchSink(docUrl: string, dispatch: PrefetchDispatch): PrefetchSink {
  return new PrefetchSink(docUrl, dispatch);
}
