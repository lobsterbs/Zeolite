

import { openDb, idbGet, idbDelete, idbGetAllKeys, idbPut, STORE_DOWNLOADS, STORE_PARTIALS } from "./extensions/idb";

export interface DownloadEntry {
  id: string;
  filename: string;
  mime: string;
  
  size: number;
  /** Bytes delivered to the page so far. */
  received: number;
  startedAt: number;
  /** 0 while active; completion timestamp otherwise. */
  endedAt: number;
  status: "active" | "done" | "error" | "cancelled" | "paused";
  
  resumable: boolean;
  /** The target (upstream) URL the file came from. */
  source: string;
  
  initiator?: "attachment" | "anchor";
  /** Whole-lifetime average bytes/second, computed at read time. */
  speed: number;
  error?: string;
}


export function downloadFilename(source: string, headers: Headers, hint?: string): string {
  const cd = headers.get("content-disposition") ?? "";
  
  const ext = cd.match(/filename\*\s*=\s*(?:"([^"]*)"|([^;\s]+))/i);
  if (ext) {
    const parts = (ext[1] ?? ext[2] ?? "").split("'");
    const val = parts.length === 3 ? parts[2] : "";
    if (val) {
      try {
        const dec = decodeURIComponent(val).trim();
        if (dec) return dec;
      } catch {
        /* broken percent-escapes: the plain filename below */
      }
    }
  }
  const quoted = cd.match(/filename\s*=\s*"([^"]*)"/i);
  if (quoted && quoted[1].trim()) return quoted[1].trim();
  const token = cd.match(/filename\s*=\s*([^;"\s]+)/i);
  if (token && token[1].trim()) return token[1].trim();


  
  if (hint !== undefined) {
    const base = hint.split(/[\\/]/).pop() ?? "";
    const clean = base.replace(/[\u0000-\u001f]/g, "").trim().slice(0, 255);
    if (clean) return clean;
  }
  try {
    const p = new URL(source).pathname.split("/").filter(Boolean).pop();
    if (p) return decodeURIComponent(p);
  } catch {
    /* not a URL: fall through */
  }
  return "download";
}


const AD_HOST_SUFFIX = "doubleclick.net";

export function isAdArtefact(source: string, filename: string): boolean {
  if (filename.toLowerCase() !== "f.txt") return false;
  let host: string;
  try {
    host = new URL(source).hostname;
  } catch {
    return false;
  }
  return host === AD_HOST_SUFFIX || host.endsWith("." + AD_HOST_SUFFIX);
}

function isValidEntry(e: unknown): e is DownloadEntry {
  if (typeof e !== "object" || e === null) return false;
  const r = e as Record<string, unknown>;
  return (
    typeof r.id === "string" &&
    typeof r.filename === "string" &&
    typeof r.mime === "string" &&
    typeof r.source === "string" &&
    Number.isFinite(r.size) &&
    Number.isFinite(r.received) &&
    Number.isFinite(r.startedAt) &&
    Number.isFinite(r.endedAt) &&
    (r.status === "active" ||
      r.status === "done" ||
      r.status === "error" ||
      r.status === "cancelled" ||
      r.status === "paused") &&
    (r.resumable === undefined || typeof r.resumable === "boolean") &&
    (r.initiator === undefined || r.initiator === "attachment" || r.initiator === "anchor") &&
    (r.error === undefined || typeof r.error === "string")
  );
}

const RING = 200;


const INTENT_LIMIT = 32;
const INTENT_TTL_MS = 20 * 1000;

export interface DownloadIntent {
  
  url: string;
  
  filename: string;
  clientId: string;
  ts: number;
}


export const ZL_DL_RESUME_MAX = 64 * 1024 * 1024;


export const ZL_DL_BUFFER_TOTAL_MAX = 128 * 1024 * 1024;

export class DownloadTracker {
  private readonly entries: DownloadEntry[] = [];
  private readonly streams = new Map<string, TransformStream<Uint8Array, Uint8Array>>();
  
  private readonly controllers = new Map<string, TransformStreamDefaultController<Uint8Array>>();
  private seq = 0;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  
  private readonly partials = new Map<string, { chunks: Uint8Array[]; n: number }>();
  private readonly resumePumps = new Set<string>();
  private resumeFetch: ((url: string, init: { headers: Record<string, string> }) => Promise<Response>) | null = null;
  /* #541: pending anchor intents, keyed by engine URL. */
  private readonly intents = new Map<string, DownloadIntent>();

  
  constructor(private readonly bufferBudget: number = ZL_DL_BUFFER_TOTAL_MAX) {}

  
  bufferedBytes(): number {
    let total = 0;
    for (const p of this.partials.values()) total += p.n;
    return total;
  }

  
  private dropBuffer(id: string): void {
    const p = this.partials.get(id);
    if (p) {
      p.chunks.length = 0;
      p.n = 0;
    }
    const entry = this.entries.find((x) => x.id === id);
    if (entry) entry.resumable = false;
    this.forgetPartial(id);
  }

  
  private admitBytes(id: string, n: number): boolean {
    if (this.bufferedBytes() + n <= this.bufferBudget) return true;
    const victims = this.entries
      .filter((e) => e.id !== id && this.partials.has(e.id))
      .sort((a, b) => Number(a.status === "active") - Number(b.status === "active"));
    for (const v of victims) {
      this.dropBuffer(v.id);
      if (this.bufferedBytes() + n <= this.bufferBudget) return true;
    }
    return this.bufferedBytes() + n <= this.bufferBudget;
  }

  
  private bufferChunk(entry: DownloadEntry, chunk: Uint8Array): void {
    const p = this.partials.get(entry.id);
    if (!entry.resumable || !p) return;
    if (p.n + chunk.byteLength > ZL_DL_RESUME_MAX || !this.admitBytes(entry.id, chunk.byteLength)) {
      this.dropBuffer(entry.id);
      return;
    }
    p.chunks.push(chunk);
    p.n += chunk.byteLength;
  }

  
  registerIntent(url: string, filename: string, clientId: string, ts = Date.now()): void {
    this.intents.delete(url); /* recency touch (the #358 FIFO lesson) */
    this.intents.set(url, { url, filename, clientId, ts });
    if (this.intents.size > INTENT_LIMIT) {
      const first = this.intents.keys().next();
      if (!first.done) this.intents.delete(first.value);
    }
  }

  
  takeIntent(url: string, clientId: string, now = Date.now()): DownloadIntent | null {
    const it = this.intents.get(url);
    if (!it) return null;
    this.intents.delete(url);
    if (now - it.ts > INTENT_TTL_MS) return null;
    if (it.clientId !== "" && clientId !== "" && it.clientId !== clientId) return null;
    return it;
  }

  
  begin(
    source: string,
    headers: Headers,
    mime: string,
    size: number,
    intent?: DownloadIntent,
  ): string {
    const id = "dl" + ++this.seq;
    this.entries.push({
      id,
      filename: downloadFilename(source, headers, intent?.filename),
      initiator: intent ? "anchor" : "attachment",
      mime,
      size,
      received: 0,
      startedAt: Date.now(),
      endedAt: 0,
      status: "active",
      source,
      speed: 0,
      resumable: size === -1 || size <= ZL_DL_RESUME_MAX,
    });
    
    if (this.entries.length > RING) {
      
      const i = this.entries.findIndex((e) => !this.streams.has(e.id) && !this.resumePumps.has(e.id));
      if (i >= 0) {
        const [gone] = this.entries.splice(i, 1);
        
        this.forgetPartial(gone.id);
      }
    }
    this.schedulePersist();
    return id;
  }

  /* ---- persistence (2.2 Arsenide) -------------------------------- */

  
  private siteKey(source: string): string {
    try {
      return "site:" + new URL(source).origin;
    } catch {
      return "site:unknown";
    }
  }

  private schedulePersist(): void {
    if (this.saveTimer !== null) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.persist().catch(() => undefined);
    }, 500);
  }

  
  async persist(): Promise<void> {
    const db = await openDb();
    const bySite = new Map<string, DownloadEntry[]>();
    for (const e of this.entries) {
      const k = this.siteKey(e.source);
      const list = bySite.get(k) ?? [];
      list.push(e);
      bySite.set(k, list);
    }
    
    const emptied = (await idbGetAllKeys(db, STORE_DOWNLOADS)).filter((k) => !bySite.has(k));
    
    const settled = await Promise.allSettled([
      ...[...bySite].map(([k, list]) => idbPut(db, STORE_DOWNLOADS, k, list)),
      ...emptied.map((k) => idbDelete(db, STORE_DOWNLOADS, k)),
    ]);
    const failed = settled.filter((r) => r.status === "rejected").length;
    if (failed > 0) {
      console.warn(`download registry: ${failed}/${settled.length} site writes failed`);
    }
  }

  
  async load(): Promise<void> {
    const db = await openDb();
    const keys = await idbGetAllKeys(db, STORE_DOWNLOADS);
    const restored: DownloadEntry[] = [];
    let skipped = 0;
    
    let purged = 0;
    for (const k of keys) {
      const rec = (await idbGet(db, STORE_DOWNLOADS, k)) as DownloadEntry[] | undefined;
      if (!Array.isArray(rec)) continue;
      for (const e of rec) {
        if (!isValidEntry(e)) {
          skipped++;
          continue;
        }
        if (isAdArtefact(e.source, e.filename)) {
          purged++;
          continue;
        }
        restored.push(
          e.status === "active"
            ? { ...e, status: "error", endedAt: Date.now(), error: "interrupted: worker restarted" }
            : { ...e, resumable: e.resumable === true }, /* #118: paused entries restore as paused */
        );
      }
    }
    if (skipped > 0) {
      console.warn(`download registry: skipped ${skipped} corrupted stored entries`);
    }
    if (purged > 0) {
      console.warn(`download registry: purged ${purged} ad artefact entries`);
      this.schedulePersist();
    }
    restored.sort((a, b) => a.startedAt - b.startedAt);
    this.entries.length = 0;
    this.entries.push(...restored.slice(-RING));
    
    try {
      const db2 = await openDb();
      const live = new Set(this.entries.map((x) => x.id));
      for (const k of await idbGetAllKeys(db2, STORE_PARTIALS)) {
        if (!live.has(k)) void idbDelete(db2, STORE_PARTIALS, k);
      }
    } catch {
      /* pruning is hygiene, never load-bearing */
    }
    
    for (const e of this.entries) {
      const n = Number(e.id.slice(2));
      if (Number.isInteger(n) && n > this.seq) this.seq = n;
    }
  }

  
  wrap(id: string, body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
    const entry = this.entries.find((x) => x.id === id);
    const tracker = this;
    
    if (entry && entry.resumable) this.partials.set(id, { chunks: [], n: 0 });
    const ts = new TransformStream<Uint8Array, Uint8Array>({
      start: (ctrl) => {
        this.controllers.set(id, ctrl);
      },
      transform(chunk, ctrl) {
        if (entry && entry.status === "active") {
          entry.received += chunk.byteLength;
          
          if (entry.resumable) tracker.bufferChunk(entry, chunk);
        }
        ctrl.enqueue(chunk);
      },
      flush() {
        if (entry && entry.status === "active") {
          entry.status = "done";
          entry.endedAt = Date.now();
          
          tracker.partials.delete(id);
        }
        tracker.schedulePersist();
      },
    });
    this.streams.set(id, ts);
    
    void body.pipeTo(ts.writable, {
      preventCancel: false,
    }).catch(() => {
      if (entry && entry.status === "active") {
        
        const p = tracker.partials.get(id);
        if (entry.resumable && p && p.n > 0) {
          entry.status = "paused";
          entry.endedAt = Date.now();
          entry.error = "interrupted: stream failed (resumable)";
          void tracker.persistPartial(id);
        } else {
          entry.status = "error";
          entry.endedAt = Date.now();
          entry.error = "stream failed";
        }
      }
    }).finally(() => {
      this.streams.delete(id);
      this.controllers.delete(id);
      this.schedulePersist();
    });
    return ts.readable;
  }

  
  cancel(id: string): boolean {
    const entry = this.entries.find((x) => x.id === id);
    const ts = this.streams.get(id);
    if (entry && entry.status === "active") {
      entry.status = "cancelled";
      entry.endedAt = Date.now();
      
      this.forgetPartial(id);
      this.schedulePersist();
    }
    if (ts) {
      const ctl = this.controllers.get(id);
      if (ctl) {
        try {
          ctl.error(new Error("cancelled"));
        } catch {
          /* already errored or closed */
        }
      }
      ts.writable.abort(new Error("cancelled")).catch(() => undefined);
      this.streams.delete(id);
      this.controllers.delete(id);
      return true;
    }
    return Boolean(entry && entry.status === "cancelled");
  }

  /* ---- resume (#118) ----------------------------------------------- */

  
  pause(id: string): boolean {
    const entry = this.entries.find((x) => x.id === id);
    const ts = this.streams.get(id);
    if (entry && entry.status === "active") {
      entry.status = "paused";
      entry.endedAt = Date.now();
      if (entry.resumable && this.partials.has(id)) {
        void this.persistPartial(id);
      } else {
        entry.resumable = false; /* nothing buffered: no resume possible */
      }
      this.schedulePersist();
    }
    if (ts) {
      const ctl = this.controllers.get(id);
      if (ctl) {
        try {
          ctl.error(new Error("paused"));
        } catch {
          /* already errored or closed */
        }
      }
      ts.writable.abort(new Error("paused")).catch(() => undefined);
      this.streams.delete(id);
      this.controllers.delete(id);
      return true;
    }
    return Boolean(entry && entry.status === "paused");
  }

  
  async resume(id: string): Promise<{ ok: boolean; error?: string }> {
    const entry = this.entries.find((x) => x.id === id);
    if (!entry) return { ok: false, error: "unknown id" };
    if (entry.status !== "paused") return { ok: false, error: "not paused" };
    if (!entry.resumable) return { ok: false, error: "no resumable bytes (cap exceeded or none buffered)" };
    if (!this.resumeFetch) return { ok: false, error: "no resume transport wired" };
    if (this.resumePumps.has(id)) return { ok: false, error: "resume already in flight" };
    
    this.resumePumps.add(id);
    try {
      return await this.doResume(id, entry, this.resumeFetch);
    } finally {
      this.resumePumps.delete(id);
    }
  }

  private async doResume(
    id: string,
    entry: DownloadEntry,
    fetchRange: (url: string, init: { headers: Record<string, string> }) => Promise<Response>,
  ): Promise<{ ok: boolean; error?: string }> {
    
    if (!this.partials.has(id)) {
      if (await this.loadPartial(id)) {
        entry.received = this.partials.get(id)!.n;
      } else {
        /* nothing survived: an honest restart from zero */
        this.partials.set(id, { chunks: [], n: 0 });
        entry.received = 0;
      }
    }
    entry.status = "active";
    entry.error = undefined;
    this.schedulePersist();
    try {
      const res = await fetchRange(entry.source, { headers: { range: "bytes=" + entry.received + "-" } });
      if (res.status === 416) {
        entry.status = "error";
        entry.endedAt = Date.now();
        entry.error = "416: upstream cannot serve the remaining range";
        this.forgetPartial(id);
        this.schedulePersist();
        return { ok: false, error: entry.error };
      }
      if (res.status === 206) {
        const m = /bytes (\d+)-/.exec(res.headers.get("content-range") ?? "");
        if (!m || Number(m[1]) !== entry.received) {
          entry.status = "paused";
          entry.error = "206 content-range mismatch: upstream answered a different start";
          this.schedulePersist();
          return { ok: false, error: entry.error };
        }
        return { ok: await this.pumpResume(id, res.body) };
      }
      
      const p = this.partials.get(id);
      if (p) {
        p.chunks.length = 0;
        p.n = 0;
      }
      entry.received = 0;
      entry.startedAt = Date.now();
      return { ok: await this.pumpResume(id, res.body) };
    } catch (err) {
      entry.status = "paused";
      entry.error = "resume failed: " + String(err);
      void this.persistPartial(id);
      this.schedulePersist();
      return { ok: false, error: entry.error };
    }
  }

  
  private async pumpResume(id: string, body: ReadableStream<Uint8Array> | null): Promise<boolean> {
    const entry = this.entries.find((x) => x.id === id);
    if (!entry || !this.partials.has(id)) {
      if (entry) {
        
        entry.status = "paused";
        entry.error = "resume artifact not retained: buffer dropped by the size cap or budget";
      }
      return false;
    }
    try {
      if (body) {
        const reader = body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          entry.received += value.byteLength;
          
          this.bufferChunk(entry, value);
        }
      }
      
      if (!this.partials.has(id)) {
        entry.status = "error";
        entry.endedAt = Date.now();
        entry.error = "resume artifact not retained: buffer dropped by the size cap or budget";
        this.schedulePersist();
        return false;
      }
      entry.status = "done";
      entry.endedAt = Date.now();
      entry.error = undefined;
      this.schedulePersist();
      return true;
    } catch (err) {
      entry.status = "paused";
      entry.endedAt = Date.now();
      entry.error = "resume interrupted: " + String(err);
      void this.persistPartial(id);
      this.schedulePersist();
      return false;
    }
  }

  
  async assemble(id: string): Promise<{ blob: Blob; filename: string; mime: string } | null> {
    const entry = this.entries.find((x) => x.id === id);
    if (!entry || (entry.status !== "done" && entry.status !== "paused")) return null;
    let p = this.partials.get(id);
    if (!p && entry.status === "paused") {
      if (!(await this.loadPartial(id))) return null;
      p = this.partials.get(id);
    }
    if (!p || p.n === 0) return null;
    return { blob: new Blob(p.chunks as unknown as BlobPart[], { type: entry.mime }), filename: entry.filename, mime: entry.mime };
  }

  
  setResumeFetch(fn: (url: string, init: { headers: Record<string, string> }) => Promise<Response>): void {
    this.resumeFetch = fn;
  }

  
  async persistPartial(id: string): Promise<void> {
    const p = this.partials.get(id);
    if (!p || p.n === 0) return;
    try {
      const db = await openDb();
      await idbPut(db, STORE_PARTIALS, id, { chunks: p.chunks, n: p.n });
    } catch {
      /* storage failure: in-memory resume only */
    }
  }

  
  private async loadPartial(id: string): Promise<boolean> {
    try {
      const db = await openDb();
      const rec = (await idbGet(db, STORE_PARTIALS, id)) as { chunks?: unknown; n?: unknown } | undefined;
      if (!rec || !Array.isArray(rec.chunks) || typeof rec.n !== "number") return false;
      const chunks = rec.chunks.filter((c): c is Uint8Array => c instanceof Uint8Array);
      if (chunks.length === 0) return false;
      const n = chunks.reduce((a, c) => a + c.byteLength, 0);
      if (n !== rec.n) return false; /* corrupted record: refuse it */
      this.partials.set(id, { chunks, n });
      return true;
    } catch {
      return false;
    }
  }

  /** Drop the partial bytes everywhere: memory and IndexedDB. */
  private forgetPartial(id: string): void {
    this.partials.delete(id);
    openDb()
      .then((db) => idbDelete(db, STORE_PARTIALS, id))
      .catch(() => undefined);
  }

  /** Newest-first view with live speeds. */
  snapshot(): DownloadEntry[] {
    const now = Date.now();
    return [...this.entries]
      .reverse()
      .map((e) => ({
        ...e,
        speed:
          e.received > 0 && e.status === "active"
            ? (e.received / Math.max(1, now - e.startedAt)) * 1000
            : e.status === "done" && e.endedAt > e.startedAt
              ? (e.received / (e.endedAt - e.startedAt)) * 1000
              : 0,
      }));
  }

  
  clearHistory(filter: { origins?: string[]; since?: number } = {}): number {
    const origins = filter.origins ?? null;
    let removed = 0;
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const e = this.entries[i];
      if (e.status === "active") continue;
      if (typeof filter.since === "number" && e.endedAt < filter.since) continue;
      if (origins !== null) {
        let o: string;
        try {
          o = new URL(e.source).origin;
        } catch {
          o = "unknown";
        }
        if (!origins.includes(o)) continue;
      }
      this.forgetPartial(e.id);
      this.entries.splice(i, 1);
      removed++;
    }
    if (removed > 0) this.schedulePersist();
    return removed;
  }

  /** Tests only. */
  reset(): void {
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.entries.length = 0;
    this.streams.clear();
    this.controllers.clear();
    this.partials.clear();
    this.resumePumps.clear();
    this.intents.clear();
    this.seq = 0;
  }
}

/* ---- shared instance + request-engine seam (#90) -------------------- */


export const DL = new DownloadTracker();


export interface DlIntentProbe {
  /** The navigation's own request URL (engine form). */
  url: string;
  /** The navigating client's id (#541 client-bound intents). */
  clientId: string;
}

export function adoptResponse(
  target: string,
  resp: Response,
  outHeaders: Headers,
  status: number,
  destination?: string,
  probe?: DlIntentProbe,
): Response | null {
  if (!resp.body) return null;
  const isAttachment = (outHeaders.get("content-disposition") ?? "").toLowerCase().includes("attachment");
  
  const intent = probe ? DL.takeIntent(probe.url, probe.clientId) : null;
  if (!isAttachment && !intent) return null;
  
  if (isAdArtefact(target, downloadFilename(target, resp.headers))) return null;
  
  if (destination !== undefined && destination !== "document") return null;
  const id = DL.begin(
    target,
    resp.headers,
    outHeaders.get("content-type") ?? "application/octet-stream",
    Number(resp.headers.get("content-length") ?? -1),
    intent ?? undefined,
  );
  return new Response(DL.wrap(id, resp.body), { status, headers: outHeaders });
}
