

import type { ExtensionId, ExtensionRecord } from "./types";
import { normalizeExtensionPath } from "./origin";

export type ActionKind = "action" | "browser_action" | "page_action";

export interface ActionState {
  title: string | null;
  badgeText: string | null;
  badgeBackgroundColor: [number, number, number, number] | null;
  badgeTextColor: [number, number, number, number] | null;
  popup: string | null;
  iconPaths: Record<string, string> | null;
  enabled: boolean;
}

export interface ActionOp {
  op: "state";
  extId: ExtensionId;
  kind: ActionKind;
  /** null = the default (all-tabs) state changed. */
  tabId: number | null;
  state: ActionState;
}

export interface ActionClick {
  tabId: number;
  button?: number;
  modifiers?: string[];
  
  tab?: unknown;
}

export type ActionClickedListener = (click: ActionClick) => void;


function colorOf(v: unknown): [number, number, number, number] | null | "invalid" {
  if (typeof v === "string") {
    const m = /^#([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(v.trim());
    if (!m) return "invalid";
    const hex = m[1].length === 3
      ? m[1].split("").map((c) => c + c).join("")
      : m[1];
    return [
      parseInt(hex.slice(0, 2), 16),
      parseInt(hex.slice(2, 4), 16),
      parseInt(hex.slice(4, 6), 16),
      255,
    ];
  }
  if (Array.isArray(v)) {
    
    if (v.length !== 3 && v.length !== 4) return "invalid";
    if (!v.every((x) => typeof x === "number")) return "invalid";
    const n = v as number[];
    if (n.some((x) => x < 0 || x > 255)) return "invalid";
    return [n[0], n[1], n[2], n.length === 4 ? n[3] : 255];
  }
  return "invalid";
}


function popupPathOf(v: unknown): string | null | "invalid" {
  if (v === null || v === "") return null;
  if (typeof v !== "string") return "invalid";
  const norm = normalizeExtensionPath(v.startsWith("/") ? v : "/" + v);
  return norm === null ? "invalid" : norm;
}

interface KindEntry {
  defaults: ActionState;
  tabs: Map<number, ActionState>;
}

export class ActionHost {
  private dispatch: ((op: ActionOp) => void) | null = null;
  private readonly kinds = new Map<string, KindEntry>();
  private readonly clicked = new Map<string, Set<ActionClickedListener>>();

  setDispatch(fn: ((op: ActionOp) => void) | null): void {
    this.dispatch = fn;
  }

  
  private entry(ext: ExtensionRecord, kind: ActionKind): KindEntry {
    const key = ext.id + "|" + kind;
    let e = this.kinds.get(key);
    if (!e) {
      const spec = ext.action && ext.action.kind === kind ? ext.action : null;
      e = {
        defaults: {
          title: spec?.defaultTitle ?? null,
          badgeText: null,
          badgeBackgroundColor: null,
          badgeTextColor: null,
          popup: spec?.defaultPopup
            ? normalizeExtensionPath(
                spec.defaultPopup.startsWith("/") ? spec.defaultPopup : "/" + spec.defaultPopup,
              )
            : null,
          iconPaths: spec && Object.keys(spec.defaultIcon).length > 0 ? { ...spec.defaultIcon } : null,
          enabled: kind !== "page_action",
        },
        tabs: new Map(),
      };
      this.kinds.set(key, e);
    }
    return e;
  }

  
  private effective(entry: KindEntry, tabId?: number | null): ActionState {
    const base = { ...entry.defaults };
    const over = tabId === undefined || tabId === null ? null : entry.tabs.get(tabId);
    if (!over) return base;
    const merged = { ...base };
    for (const [k, v] of Object.entries(over)) {
      if (v !== null && v !== undefined) (merged as unknown as Record<string, unknown>)[k] = v;
    }
    return merged;
  }

  
  private apply(
    ext: ExtensionRecord,
    kind: ActionKind,
    tabId: number | null | undefined,
    patch: Partial<ActionState>,
  ): ActionState {
    const entry = this.entry(ext, kind);
    let target: ActionState;
    if (tabId === undefined || tabId === null) {
      Object.assign(entry.defaults, patch);
      target = { ...entry.defaults };
    } else {
      const current = this.effective(entry, tabId);
      Object.assign(current, patch);
      
      const over: Record<string, unknown> = {};
      for (const k of Object.keys(current) as Array<keyof ActionState>) {
        if (current[k] !== entry.defaults[k]) over[k] = current[k];
      }
      entry.tabs.set(tabId, over as unknown as ActionState);
      target = current;
    }
    this.dispatch?.({
      op: "state",
      extId: ext.id,
      kind,
      tabId: tabId ?? null,
      state: target,
    });
    return target;
  }

  
  listFor(extId: ExtensionId): Array<{ extId: ExtensionId; kind: ActionKind; defaults: ActionState }> {
    const out: Array<{ extId: ExtensionId; kind: ActionKind; defaults: ActionState }> = [];
    for (const [key, e] of this.kinds) {
      const [id, kind] = key.split("|") as [ExtensionId, ActionKind];
      if (id !== extId) continue;
      out.push({ extId: id, kind, defaults: { ...e.defaults } });
    }
    return out;
  }

  
  touch(ext: ExtensionRecord, kind: ActionKind): ActionState {
    return { ...this.entry(ext, kind).defaults };
  }

  
  popupFor(ext: ExtensionRecord, kind: ActionKind, tabId?: number | null): string | null {
    return this.effective(this.entry(ext, kind), tabId ?? null).popup;
  }

  isEnabled(ext: ExtensionRecord, kind: ActionKind, details?: { tabId?: number | null }): boolean {
    return this.effective(this.entry(ext, kind), details?.tabId ?? null).enabled;
  }

  getTitle(ext: ExtensionRecord, kind: ActionKind, details?: { tabId?: number | null }): string | null {
    return this.effective(this.entry(ext, kind), details?.tabId ?? null).title;
  }

  getBadgeText(ext: ExtensionRecord, kind: ActionKind, details?: { tabId?: number | null }): string | null {
    return this.effective(this.entry(ext, kind), details?.tabId ?? null).badgeText;
  }

  getBadgeBackgroundColor(
    ext: ExtensionRecord,
    kind: ActionKind,
    details?: { tabId?: number | null },
  ): [number, number, number, number] | null {
    return this.effective(this.entry(ext, kind), details?.tabId ?? null).badgeBackgroundColor;
  }

  getBadgeTextColor(
    ext: ExtensionRecord,
    kind: ActionKind,
    details?: { tabId?: number | null },
  ): [number, number, number, number] | null {
    return this.effective(this.entry(ext, kind), details?.tabId ?? null).badgeTextColor;
  }

  getPopup(ext: ExtensionRecord, kind: ActionKind, details?: { tabId?: number | null }): string | null {
    return this.effective(this.entry(ext, kind), details?.tabId ?? null).popup;
  }

  setTitle(ext: ExtensionRecord, kind: ActionKind, details: { title?: unknown; tabId?: number | null }): void {
    const t = details.title === null ? null : typeof details.title === "string" ? details.title : undefined;
    if (t === undefined) throw new Error("zeolite: setTitle requires a string or null title");
    this.apply(ext, kind, details.tabId, { title: t });
  }

  setBadgeText(ext: ExtensionRecord, kind: ActionKind, details: { text?: unknown; tabId?: number | null }): void {
    const t = details.text === null || details.text === "" ? null : typeof details.text === "string" ? details.text : undefined;
    if (t === undefined) throw new Error("zeolite: setBadgeText requires a string or null text");
    this.apply(ext, kind, details.tabId, { badgeText: t });
  }

  private setBadgeColor(
    ext: ExtensionRecord,
    kind: ActionKind,
    key: "badgeBackgroundColor" | "badgeTextColor",
    details: { color?: unknown; tabId?: number | null },
  ): void {
    const c = colorOf(details.color);
    if (c === "invalid") throw new Error("zeolite: badge color must be a #rrggbb string or an [r,g,b(,a)] array");
    this.apply(ext, kind, details.tabId, { [key]: c } as Partial<ActionState>);
  }

  setBadgeBackgroundColor(ext: ExtensionRecord, kind: ActionKind, details: { color?: unknown; tabId?: number | null }): void {
    this.setBadgeColor(ext, kind, "badgeBackgroundColor", details);
  }

  setBadgeTextColor(ext: ExtensionRecord, kind: ActionKind, details: { color?: unknown; tabId?: number | null }): void {
    this.setBadgeColor(ext, kind, "badgeTextColor", details);
  }

  setPopup(ext: ExtensionRecord, kind: ActionKind, details: { popup?: unknown; tabId?: number | null }): void {
    const p = popupPathOf(details.popup);
    if (p === "invalid") throw new Error("zeolite: setPopup requires a package-relative path or null");
    this.apply(ext, kind, details.tabId, { popup: p });
  }

  
  setIcon(ext: ExtensionRecord, kind: ActionKind, details: { path?: unknown; tabId?: number | null }): void {
    if (typeof details.path === "string") {
      const norm = popupPathOf(details.path);
      if (norm === "invalid" || norm === null) throw new Error("zeolite: setIcon path must be a package-relative path");
      this.apply(ext, kind, details.tabId, { iconPaths: { "38": norm } });
      return;
    }
    if (details.path !== null && typeof details.path === "object" && !Array.isArray(details.path)) {
      const out: Record<string, string> = {};
      for (const [size, p] of Object.entries(details.path as Record<string, unknown>)) {
        const norm = popupPathOf(p);
        if (norm === "invalid" || norm === null) {
          throw new Error("zeolite: setIcon path for size " + size + " must be a package-relative path");
        }
        out[size] = norm;
      }
      this.apply(ext, kind, details.tabId, { iconPaths: Object.keys(out).length > 0 ? out : null });
      return;
    }
    throw new Error("zeolite: setIcon requires a path string or size map (ImageData is not supported)");
  }

  enable(ext: ExtensionRecord, kind: ActionKind, tabId?: number | null): void {
    this.apply(ext, kind, tabId, { enabled: true });
  }

  disable(ext: ExtensionRecord, kind: ActionKind, tabId?: number | null): void {
    this.apply(ext, kind, tabId, { enabled: false });
  }

  
  show(ext: ExtensionRecord, tabId: number): void {
    if (typeof tabId !== "number") throw new Error("zeolite: pageAction.show requires a tabId");
    this.apply(ext, "page_action", tabId, { enabled: true });
  }

  hide(ext: ExtensionRecord, tabId: number): void {
    if (typeof tabId !== "number") throw new Error("zeolite: pageAction.hide requires a tabId");
    this.apply(ext, "page_action", tabId, { enabled: false });
  }

  isShown(ext: ExtensionRecord, details?: { tabId?: number | null }): boolean {
    return this.isEnabled(ext, "page_action", details);
  }

  onClicked(extId: ExtensionId, kind: ActionKind, l: ActionClickedListener): () => void {
    const key = extId + "|" + kind;
    let set = this.clicked.get(key);
    if (!set) {
      set = new Set();
      this.clicked.set(key, set);
    }
    set.add(l);
    return () => set?.delete(l);
  }

  
  click(extId: string, kind: ActionKind, info: ActionClick): boolean {
    const key = extId + "|" + kind;
    const set = this.clicked.get(key);
    if (!set) return false;
    for (const l of [...set]) {
      try {
        l(info);
      } catch {
        /* a broken listener is the extension's own problem */
      }
    }
    return true;
  }

  /** Uninstall cleanup (manager.uninstall, next to ALARMS.drop). */
  drop(extId: ExtensionId): void {
    for (const key of [...this.kinds.keys()]) {
      if (key.startsWith(extId + "|")) this.kinds.delete(key);
    }
    for (const key of [...this.clicked.keys()]) {
      if (key.startsWith(extId + "|")) this.clicked.delete(key);
    }
  }
}

export const ACTION = new ActionHost();
