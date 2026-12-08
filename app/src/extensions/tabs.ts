

import type { ExtensionRecord } from "./types";
import { hostPatternsMatch } from "./permissions";
import { checkPageToken } from "./serve";

export interface UiTab {
  id: number;
  index: number;
  url: string;
  title: string;
  active: boolean;
  incognito?: boolean;
  pinned?: boolean;
  windowId?: number;
  /** UI-set marker used to resolve a pending tabs.create(). */
  nonce?: string;
}

export interface TabChangeInfo {
  url?: string;
  title?: string;
  pinned?: boolean;
  active?: boolean;
}

export type TabsEvent =
  | { type: "created"; tab: UiTab }
  | { type: "updated"; tabId: number; change: TabChangeInfo; tab: UiTab }
  | { type: "activated"; tabId: number; windowId: number }
  | { type: "removed"; tabId: number; windowId: number };

export type TabsListener = (ev: TabsEvent) => void;

export interface TabsOp {
  op: "create" | "update" | "remove";
  nonce?: string;
  tabId?: number;
  props?: Record<string, unknown>;
}

/** One background -> content-script message envelope
    (tabs.sendMessage). */
export interface TabMessage {
  nonce: string;
  msg: unknown;
}

type CreateProps = { url?: string; active?: boolean; index?: number };
type UpdateProps = { active?: boolean; url?: string };

function cloneTab(t: UiTab): UiTab {
  return { ...t };
}

function validUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" || u.protocol === "ftp:" || u.protocol === "file:";
  } catch {
    return false;
  }
}


function validExtPageUrl(url: string): boolean {
  if (!url.startsWith("/")) return false;
  let u: URL;
  try {
    u = new URL("https://engine.invalid" + url);
  } catch {
    return false;
  }
  const extId = u.searchParams.get("zlExt");
  const tok = u.searchParams.get("zlPageTok");
  if (!extId || !tok) return false;
  return checkPageToken(extId, u.pathname, tok);
}

type PendingUpdate = { want: UpdateProps; resolve: () => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };


const OP_DEADLINE_MS = 30000;

export class TabRegistry {
  private readonly tabs = new Map<number, UiTab>();
  private readonly listeners = new Set<TabsListener>();
  private readonly pendingCreate = new Map<string, (t: UiTab) => void>();
  private readonly pendingRemove = new Map<
    number,
    Array<{ timer: ReturnType<typeof setTimeout>; done: () => void }>
  >();
  private readonly pendingUpdate = new Map<number, PendingUpdate[]>();
  private dispatch: ((op: TabsOp) => void) | null = null;
  private messageDispatch:
    | ((tabId: number, tabUrl: string, extId: string, payload: TabMessage) => void)
    | null = null;
  private readonly pendingMessages = new Map<
    string,
    { tabId: number; extId: string; resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  private nonceSeq = 0;

  setDispatch(fn: ((op: TabsOp) => void) | null): void {
    this.dispatch = fn;
  }

  
  setMessageDispatch(
    fn: ((tabId: number, tabUrl: string, extId: string, payload: TabMessage) => void) | null,
  ): void {
    this.messageDispatch = fn;
  }

  
  sendMessage(
    ext: ExtensionRecord,
    tabId: number,
    msg: unknown,
    options?: { frameId?: number },
  ): Promise<unknown> {
    const tab = this.tabs.get(tabId);
    if (!tab) return Promise.reject(new Error("Invalid tab ID: " + tabId));
    if (options && options.frameId !== undefined) {
      return Promise.reject(
        new Error("zeolite: frame targeting is not supported; content scripts run in the page world"),
      );
    }
    if (!hostPatternsMatch(ext.hostPermissions, tab.url)) {
      return Promise.reject(
        new Error("zeolite: tabs.sendMessage requires a host permission for " + tab.url),
      );
    }
    if (!this.messageDispatch) {
      return Promise.reject(new Error("zeolite: no tab host attached to this engine"));
    }
    const dispatch = this.messageDispatch;
    
    const nonce =
      "zl-m-" +
      (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : ++this.nonceSeq + "-" + Math.random().toString(36).slice(2));
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingMessages.delete(nonce)) {
          reject(new Error("zeolite: tabs.sendMessage timed out; no content-script listener replied"));
        }
      }, 30000);
      this.pendingMessages.set(nonce, {
        tabId,
        extId: ext.id,
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      dispatch(tabId, tab.url, ext.id, { nonce, msg });
    });
  }

  
  private rejectPendingForTab(tabId: number): void {
    for (const [nonce, p] of this.pendingMessages) {
      if (p.tabId !== tabId) continue;
      this.pendingMessages.delete(nonce);
      p.reject(new Error("zeolite: tab closed before a content script replied"));
    }
  }

  
  resolveTabMessage(nonce: string, extId: string, response: unknown): void {
    const p = this.pendingMessages.get(nonce);
    
    if (!p || p.extId !== extId) return;
    this.pendingMessages.delete(nonce);
    p.resolve(response);
  }

  
  rejectTabMessage(nonce: string, extId: string, error: string): void {
    const p = this.pendingMessages.get(nonce);
    /* #185: same binding as resolveTabMessage. */
    if (!p || p.extId !== extId) return;
    this.pendingMessages.delete(nonce);
    p.reject(new Error(error));
  }

  subscribe(l: TabsListener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  list(): UiTab[] {
    const out: UiTab[] = [];
    for (const t of this.tabs.values()) out.push(cloneTab(t));
    return out.sort((a, b) => a.index - b.index);
  }

  get(id: number): UiTab | null {
    const t = this.tabs.get(id);
    return t ? cloneTab(t) : null;
  }

  activeTab(): UiTab | null {
    for (const t of this.tabs.values()) if (t.active) return cloneTab(t);
    return null;
  }

  
  private titleMatch(pat: string, title: string): boolean {
    if (!pat.includes("*")) return pat === title;
    const re = new RegExp(
      "^" + pat.split("*").map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$",
    );
    return re.test(title);
  }

  query(q: Record<string, unknown>): UiTab[] {
    /* #286: title filtering (string or array of patterns). */
    const titlePats =
      q.title === undefined
        ? null
        : (Array.isArray(q.title) ? q.title : [q.title]).map(String);
    const out: UiTab[] = [];
    for (const t of this.tabs.values()) {
      if (q.active !== undefined && t.active !== !!q.active) continue;
      if (q.pinned !== undefined && !!(t.pinned ?? false) !== !!q.pinned) continue;
      if (q.windowId !== undefined && (t.windowId ?? 1) !== q.windowId) continue;
      if (q.index !== undefined && t.index !== q.index) continue;
      if (q.url !== undefined) {
        const pats = (Array.isArray(q.url) ? q.url : [q.url]).map(String);
        if (!hostPatternsMatch(pats, t.url)) continue;
      }
      if (titlePats && !titlePats.some((p) => this.titleMatch(p, t.title ?? ""))) continue;
      out.push(cloneTab(t));
    }
    return out.sort((a, b) => a.index - b.index);
  }

  
  syncFromUi(incoming: UiTab[]): void {
    const next = new Map<number, UiTab>();
    for (const raw of incoming) {
      if (typeof raw.id !== "number" || typeof raw.url !== "string") continue;
      next.set(raw.id, cloneTab(raw));
    }
    for (const [id, prev] of this.tabs) {
      if (next.has(id)) continue;
      this.fire({ type: "removed", tabId: id, windowId: prev.windowId ?? 1 });
      this.rejectPendingForTab(id);
      const waits = this.pendingRemove.get(id);
      if (waits) {
        this.pendingRemove.delete(id);
        for (const w of waits) {
          clearTimeout(w.timer);
          w.done();
        }
      }
      
      const ups = this.pendingUpdate.get(id);
      if (ups) {
        this.pendingUpdate.delete(id);
        for (const w of ups) {
          clearTimeout(w.timer);
          w.reject(new Error("zeolite: tab closed before the update was observed"));
        }
      }
    }
    for (const [id, t] of next) {
      const prev = this.tabs.get(id);
      if (!prev) {
        this.fire({ type: "created", tab: cloneTab(t) });
        continue;
      }
      const change: TabChangeInfo = {};
      if (t.url !== prev.url) change.url = t.url;
      if (t.title !== prev.title) change.title = t.title;
      if (!!(t.pinned ?? false) !== !!(prev.pinned ?? false)) change.pinned = !!(t.pinned ?? false);
      if (t.active && !prev.active) change.active = true;
      if (Object.keys(change).length > 0) {
        this.fire({ type: "updated", tabId: id, change, tab: cloneTab(t) });
      }
      if (t.active && !prev.active) {
        this.fire({ type: "activated", tabId: id, windowId: t.windowId ?? 1 });
      }
    }
    this.tabs.clear();
    for (const [id, t] of next) this.tabs.set(id, t);
    
    for (const t of this.tabs.values()) {
      if (typeof t.nonce !== "string") continue;
      const resolve = this.pendingCreate.get(t.nonce);
      this.pendingCreate.delete(t.nonce);
      const done = cloneTab(t);
      delete t.nonce;
      if (resolve) resolve(done);
    }
    /* Pending updates resolve when the change is observed. */
    for (const [id, waits] of [...this.pendingUpdate.entries()]) {
      const t = this.tabs.get(id);
      const still: PendingUpdate[] = [];
      for (const w of waits) {
        if (t && this.satisfied(t, w.want)) {
          clearTimeout(w.timer);
          w.resolve();
        } else still.push(w);
      }
      if (still.length === 0) this.pendingUpdate.delete(id);
      else this.pendingUpdate.set(id, still);
    }
  }

  private satisfied(t: UiTab, want: UpdateProps): boolean {
    if (want.active !== undefined && t.active !== !!want.active) return false;
    if (want.url !== undefined && t.url !== want.url) return false;
    return true;
  }

  create(props: CreateProps): Promise<UiTab> {
    if (!this.dispatch) return Promise.reject(new Error("zeolite: no tab host attached to this engine"));
    if (props.url !== undefined && !validUrl(props.url) && !validExtPageUrl(props.url)) {
      return Promise.reject(new Error("zeolite: tabs.create: unsupported URL: " + String(props.url)));
    }
    const nonce = "zl-c" + ++this.nonceSeq;
    
    const p = new Promise<UiTab>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingCreate.delete(nonce)) {
          reject(new Error("zeolite: tabs.create timed out; no tab host acknowledgement"));
        }
      }, OP_DEADLINE_MS);
      this.pendingCreate.set(nonce, (t) => {
        clearTimeout(timer);
        resolve(t);
      });
    });
    this.dispatch({ op: "create", nonce, props: { ...props } });
    return p;
  }

  update(tabId: number | null, props: UpdateProps): Promise<void> {
    if (!this.dispatch) return Promise.reject(new Error("zeolite: no tab host attached to this engine"));
    const id = tabId ?? this.activeTab()?.id ?? null;
    if (id === null || !this.tabs.has(id)) {
      return Promise.reject(new Error("Invalid tab ID: " + String(id)));
    }
    const want: UpdateProps = {};
    if (props.active !== undefined) want.active = !!props.active;
    if (props.url !== undefined) want.url = props.url;
    return new Promise<void>((resolve, reject) => {
      let waits = this.pendingUpdate.get(id);
      if (!waits) {
        waits = [];
        this.pendingUpdate.set(id, waits);
      }
      
      const timer = setTimeout(() => {
        const list = this.pendingUpdate.get(id);
        if (!list) return;
        const rest = list.filter((w) => w.timer !== timer);
        if (rest.length === 0) this.pendingUpdate.delete(id);
        else this.pendingUpdate.set(id, rest);
        reject(new Error("zeolite: tabs.update timed out; the change was never observed"));
      }, OP_DEADLINE_MS);
      waits.push({ want, resolve, reject, timer });
      this.dispatch?.({ op: "update", tabId: id, props: { ...want } });
    });
  }

  remove(ids: number[]): Promise<void> {
    if (!this.dispatch) return Promise.reject(new Error("zeolite: no tab host attached to this engine"));
    for (const id of ids) {
      if (!this.tabs.has(id)) return Promise.reject(new Error("Invalid tab ID: " + id));
    }
    const uniq = [...new Set(ids)];
    return new Promise<void>((resolve, reject) => {
      let left = uniq.length;
      let failed = false;
      for (const id of uniq) {
        let waits = this.pendingRemove.get(id);
        if (!waits) {
          waits = [];
          this.pendingRemove.set(id, waits);
        }
        
        const timer = setTimeout(() => {
          const list = this.pendingRemove.get(id);
          if (!list) return;
          const rest = list.filter((w) => w.timer !== timer);
          if (rest.length === 0) this.pendingRemove.delete(id);
          else this.pendingRemove.set(id, rest);
          if (!failed) {
            failed = true;
            reject(new Error("zeolite: tabs.remove timed out; the tab was never observed gone"));
          }
        }, OP_DEADLINE_MS);
        waits.push({
          timer,
          done: () => {
            clearTimeout(timer);
            if (--left === 0) resolve();
          },
        });
        this.dispatch?.({ op: "remove", tabId: id });
      }
    });
  }

  private fire(ev: TabsEvent): void {
    for (const l of [...this.listeners]) {
      try {
        l(ev);
      } catch {
        /* a broken listener is the extension's own problem */
      }
    }
  }
}

export const TABS = new TabRegistry();

function canSeeUrl(ext: ExtensionRecord, url: string): boolean {
  return ext.permissions.includes("tabs") || hostPatternsMatch(ext.hostPermissions, url);
}


export function tabView(ext: ExtensionRecord, tab: UiTab): Record<string, unknown> {
  const allowed = canSeeUrl(ext, tab.url);
  return {
    id: tab.id,
    index: tab.index,
    windowId: tab.windowId ?? 1,
    active: tab.active,
    pinned: !!(tab.pinned ?? false),
    incognito: !!(tab.incognito ?? false),
    ...(allowed ? { url: tab.url, title: tab.title } : {}),
  };
}


export function changeView(
  ext: ExtensionRecord,
  change: TabChangeInfo,
  tabUrl?: string,
): Record<string, unknown> {
  const allowed = canSeeUrl(ext, change.url ?? tabUrl ?? "");
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(change)) {
    if ((k === "url" || k === "title") && !allowed) continue;
    out[k] = v;
  }
  return out;
}


