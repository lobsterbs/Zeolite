/// <reference lib="webworker" />


export const PREFETCH_MAX_INFLIGHT_PER_DOC = 8;
export const PREFETCH_MAX_INFLIGHT_GLOBAL = 24;
export const PREFETCH_DOC_BYTE_CAP = 8 * 1024 * 1024;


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
  
  full(): boolean {
    return this.closed || this.inFlight >= this.maxInFlight || this.bytes > this.byteCap || globalInFlight >= PREFETCH_MAX_INFLIGHT_GLOBAL;
  }
  /* Account response-header bytes against the per-document cap. */
  reportBytes(n: number): void {
    if (Number.isFinite(n) && n > 0) this.bytes += n;
    if (this.bytes > this.byteCap) this.closed = true;
  }
  
  release(): void {
    this.inFlight--;
    globalInFlight--;
  }
}

export function makePrefetchSink(docUrl: string, dispatch: PrefetchDispatch): PrefetchSink {
  return new PrefetchSink(docUrl, dispatch);
}
