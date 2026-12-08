

import { DIAG } from "../diag";
import { openDb, idbDelete, idbGetAll, idbPut, STORE_HANDOFFS } from "./idb";
import type { ExtensionRecord } from "./types";

export interface DownloadOptions {
  url: string;
  filename?: string;
  saveAs?: boolean;
}

export interface DownloadOp {
  op: "download";
  id: number;
  
  extId: string;
  url: string;
  filename?: string;
  saveAs?: boolean;
}

export type DownloadStatus = "active" | "done" | "error" | "cancelled";

export interface DownloadState {
  id: number;
  extId: string;
  status: DownloadStatus;
  url: string;
  filename?: string;
  received: number;
  size?: number;
  error?: string;
  started: number;
  ended?: number;
  
  recoveredAt?: number;
}


export interface DownloadChange {
  id: number;
  status: DownloadStatus;
  received: number;
  size?: number;
  error?: string;
  ended?: number;
}

export type DownloadsChangedListener = (delta: DownloadChange) => void;

export type DownloadCreatedListener = (item: DownloadState) => void;

export type DownloadErasedListener = (downloadId: number) => void;

const TERMINAL: Record<string, boolean> = { done: true, error: true, cancelled: true };


export const HANDOFF_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

function isValidHandoff(v: unknown): v is DownloadState {
  const st = v as DownloadState | undefined;
  return (
    !!st &&
    typeof st.id === "number" &&
    typeof st.extId === "string" &&
    typeof st.status === "string" &&
    typeof st.url === "string" &&
    typeof st.started === "number"
  );
}

export class DownloadsHost {
  private seq = 0;
  private dispatch: ((op: DownloadOp) => void) | null = null;
  private readonly states = new Map<number, DownloadState>();
  private readonly changed = new Map<string, Set<DownloadsChangedListener>>();
  private readonly created = new Map<string, Set<DownloadCreatedListener>>();
  private readonly erased = new Map<string, Set<DownloadErasedListener>>();
  
  private readonly terminalWarned = new Set<number>();

  setDispatch(fn: ((op: DownloadOp) => void) | null): void {
    this.dispatch = fn;
  }

  
  private async persistState(st: DownloadState): Promise<void> {
    try {
      const db = await openDb();
      await idbPut(db, STORE_HANDOFFS, String(st.id), st);
    } catch (err) {
      DIAG.failure({
        category: "EXTENSION",
        cause: "extension",
        severity: "warning",
        message: "download handoff persistence failed",
        technicalReason: String(err),
      });
    }
  }

  async download(ext: ExtensionRecord, opts: DownloadOptions): Promise<number> {
    if (!ext.permissions.includes("downloads")) {
      throw new Error("zeolite: permission 'downloads' not granted to this extension");
    }
    if (!opts || typeof opts.url !== "string") {
      throw new Error("zeolite: downloads.download requires a url");
    }
    if (!this.dispatch) {
      throw new Error("zeolite: no download host attached to this engine");
    }
    const id = ++this.seq;
    this.dispatch({
      op: "download",
      id,
      extId: ext.id,
      url: opts.url,
      filename: opts.filename,
      saveAs: opts.saveAs,
    });
    const st: DownloadState = {
      id,
      extId: ext.id,
      status: "active",
      url: opts.url,
      filename: opts.filename,
      received: 0,
      started: Date.now(),
    };
    this.states.set(id, st);
    
    await this.persistState(st);
    
    this.fireCreated(st.extId, { ...st });
    return id;
  }

  
  applyState(
    id: number,
    status: string,
    extra: { received?: unknown; size?: unknown; error?: unknown } = {},
  ): { extId: string; delta: DownloadChange } | null {
    const st = this.states.get(id);
    if (!st) return null;
    if (TERMINAL[st.status]) {
      if (!this.terminalWarned.has(id)) {
        this.terminalWarned.add(id);
        DIAG.failure({
          category: "EXTENSION",
          cause: "extension",
          severity: "warning",
          message: "terminal download state re-reported for handoff " + id + " (terminal is final)",
        });
      }
      return null;
    }
    if (status !== "active" && !TERMINAL[status]) return null;
    st.status = status as DownloadStatus;
    if (typeof extra.received === "number" && extra.received >= 0) st.received = extra.received;
    if (typeof extra.size === "number" && extra.size >= 0) st.size = extra.size;
    if (typeof extra.error === "string") st.error = extra.error;
    if (TERMINAL[status]) st.ended = Date.now();
    void this.persistState(st);
    return { extId: st.extId, delta: this.changeOf(st) };
  }

  changeOf(st: DownloadState): DownloadChange {
    return {
      id: st.id,
      status: st.status,
      received: st.received,
      size: st.size,
      error: st.error,
      ended: st.ended,
    };
  }

  
  async load(): Promise<void> {
    let db: IDBDatabase;
    try {
      db = await openDb();
    } catch {
      return; /* storage unavailable: in-memory registry only */
    }
    let rows: unknown[];
    try {
      rows = await idbGetAll(db, STORE_HANDOFFS);
    } catch (err) {
      DIAG.failure({
        category: "EXTENSION",
        cause: "extension",
        severity: "warning",
        message: "download handoff restore failed",
        technicalReason: String(err),
      });
      return;
    }
    const now = Date.now();
    for (const row of rows) {
      if (!isValidHandoff(row)) continue;
      const st = row as DownloadState;
      if (now - st.started > HANDOFF_RETENTION_MS) {
        void idbDelete(db, STORE_HANDOFFS, String(st.id));
        continue;
      }
      this.states.set(st.id, TERMINAL[st.status] ? st : { ...st, recoveredAt: now });
      
      if (st.id > this.seq) this.seq = st.id;
    }
  }
  
  clearHistory(filter: { since?: number } = {}): number {
    let removed = 0;
    for (const [id, st] of this.states) {
      if (!TERMINAL[st.status]) continue;
      if (typeof filter.since === "number" && (st.ended ?? 0) < filter.since) continue;
      this.states.delete(id);
      removed++;
    }
    return removed;
  }

  /** Tests only. */
  resetForTests(): void {
    this.states.clear();
    this.changed.clear();
    this.created.clear();
    this.erased.clear();
    this.seq = 0;
    this.dispatch = null;
  }

  
  search(ext: ExtensionRecord, query: { id?: number } = {}): DownloadState[] {
    if (!ext.permissions.includes("downloads")) {
      throw new Error("zeolite: permission 'downloads' not granted to this extension");
    }
    const own = [...this.states.values()].filter((s) => s.extId === ext.id);
    const rows = typeof query.id === "number" ? own.filter((s) => s.id === query.id) : own;
    return rows.sort((a, b) => b.started - a.started).map((s) => ({ ...s }));
  }

  onChanged(extId: string, l: DownloadsChangedListener): () => void {
    let set = this.changed.get(extId);
    if (!set) {
      set = new Set();
      this.changed.set(extId, set);
    }
    set.add(l);
    return () => set?.delete(l);
  }

  
  notify(extId: string, delta: DownloadChange): void {
    const set = this.changed.get(extId);
    if (!set) return;
    for (const l of [...set]) {
      try {
        l(delta);
      } catch {
        /* a broken listener is the extension's own problem */
      }
    }
  }

  
  async erase(ext: ExtensionRecord, query: { id?: number; limit?: number } = {}): Promise<number[]> {
    if (!ext.permissions.includes("downloads")) {
      throw new Error("zeolite: permission 'downloads' not granted to this extension");
    }
    let rows = [...this.states.values()].filter((s) => s.extId === ext.id && TERMINAL[s.status]);
    if (typeof query.id === "number") rows = rows.filter((s) => s.id === query.id);
    rows.sort((a, b) => a.id - b.id);
    if (typeof query.limit === "number" && query.limit >= 0) rows = rows.slice(0, query.limit);
    if (rows.length === 0) return [];
    for (const st of rows) {
      this.states.delete(st.id);
      this.fireErased(st.extId, st.id);
    }
    try {
      const db = await openDb();
      for (const st of rows) void idbDelete(db, STORE_HANDOFFS, String(st.id));
    } catch {
      /* storage unavailable: in-memory registry only */
    }
    return rows.map((s) => s.id);
  }

  onCreated(extId: string, l: DownloadCreatedListener): () => void {
    let set = this.created.get(extId);
    if (!set) {
      set = new Set();
      this.created.set(extId, set);
    }
    set.add(l);
    return () => set?.delete(l);
  }

  onErased(extId: string, l: DownloadErasedListener): () => void {
    let set = this.erased.get(extId);
    if (!set) {
      set = new Set();
      this.erased.set(extId, set);
    }
    set.add(l);
    return () => set?.delete(l);
  }

  private fireCreated(extId: string, item: DownloadState): void {
    const set = this.created.get(extId);
    if (!set) return;
    for (const l of [...set]) {
      try {
        l(item);
      } catch {
        /* a broken listener is the extension's own problem */
      }
    }
  }

  private fireErased(extId: string, downloadId: number): void {
    const set = this.erased.get(extId);
    if (!set) return;
    for (const l of [...set]) {
      try {
        l(downloadId);
      } catch {
        /* a broken listener is the extension's own problem */
      }
    }
  }

}

export const DOWNLOADS = new DownloadsHost();
