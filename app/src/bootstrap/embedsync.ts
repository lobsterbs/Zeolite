
import { controlQuery } from "./controlquery";
import { onVlocChange } from "./vloc";
import { NativeURL } from "./anchorshim";

type Popup = { href: string; fallback: () => void; top?: boolean; pid: string; name: string; dead?: boolean };
const popups = new WeakMap<object, (p: Popup) => void>();

const facadeRouted = new WeakSet<object>();
const shut = new WeakSet<object>();
const byPid = new Map<string, object>();
const pidOf = new WeakMap<object, string>();
const pendingByPid = new Map<string, Popup>();
const lastOpen = new WeakMap<object, { pid: string; name: string }>();
const ops = new WeakMap<object, (op: string, pid: string, name: string, data?: Record<string, unknown>) => void>();
let pidSeq = 0;
function originOk(t: unknown): boolean {
  if (typeof t !== "string" || t === "") return false;
  try {
    return new NativeURL(t).origin !== "null";
  } catch {
    return false;
  }
}
const namedFacades = new Map<string, object>();
export function popupFacade(w: object): object | null {
  if (!facadeRouted.has(w)) return null;
  const st = lastOpen.get(w);
  if (!st) return null;
  const n = st.name;
  let f = n ? namedFacades.get(n) : undefined;
  if (!f) {
    const pid = st.pid;
    const send = (op: string, data?: Record<string, unknown>): void => {
      ops.get(w)?.(op, pidOf.get(f as object) ?? pid, n, data);
    };
    f = {
      name: n,
      get closed(): boolean {
        return shut.has(f as object);
      },
      focus() {
        send("popupFocus");
      },
      
      close() {
        shut.add(f as object);
        const p = pendingByPid.get(pidOf.get(f as object) ?? pid);
        if (p) p.dead = true;
        else send("popupClose");
      },
      postMessage(msg: unknown, targetOrigin?: unknown) {
        const t = typeof targetOrigin === "string" ? targetOrigin : "*";
        if (t !== "*" && !originOk(t)) {
          const DE = (globalThis as Record<string, unknown>).DOMException;
          if (typeof DE === "function")
            throw new (DE as new (m: string, n: string) => Error)("Invalid targetOrigin '" + String(targetOrigin) + "'", "SyntaxError");
          throw new Error("Invalid targetOrigin '" + String(targetOrigin) + "'");
        }
        send("popupMessage", { msg, targetOrigin: t });
      },
    };
    pidOf.set(f, pid);
    byPid.set(pid, f);
    if (n) namedFacades.set(n, f);
  } else {
    
    const old = pidOf.get(f);
    if (old !== undefined) {
      const q = pendingByPid.get(old);
      if (q) q.dead = true;
      byPid.delete(old);
      pendingByPid.delete(old);
    }
    pidOf.set(f, st.pid);
    byPid.set(st.pid, f);
  }
  return f;
}

export function embedPopup(w: object, href: string, fallback: () => void, top?: boolean, name?: string): boolean {
  const open = popups.get(w);
  if (!open) return false;
  const n = typeof name === "string" ? name : "";
  const pid = "zlp" + ++pidSeq;
  open({ href, fallback, top, pid, name: n });
  lastOpen.set(w, { pid, name: n });
  return true;
}

export function applyEmbedSync(w: Record<string, unknown>): void {
  let parent: unknown;
  try { parent = w.parent; } catch { return; }
  if (!parent || parent === w) return;
  let origin = "";
  let base = "";
  let cur = "";
  let clientId = "";
  const pending: Popup[] = [];
  let settled = false;
  
  let cancel = () => {};
  let attempts = 0;
  const finish = (standalone: boolean): void => {
    if (settled) return;
    settled = true;
    cancel();
    facadeRouted.delete(w);
    ops.delete(w);
    
    for (const f of byPid.values()) shut.add(f);
    byPid.clear();
    pendingByPid.clear();
    namedFacades.clear();
    if (standalone) popups.delete(w);
    else popups.set(w, () => {}); 
    for (const p of pending.splice(0)) {
      if (standalone) { try { p.fallback(); } catch { /* popup blocked */ } }
    }
  };
  popups.set(w, (p) => { if (pending.length < 32) { pending.push(p); pendingByPid.set(p.pid, p); } });
  
  facadeRouted.add(w);
  const post = (m: unknown): void => {
    try { (parent as { postMessage(m: unknown, o: string): void }).postMessage(m, origin); }
    catch { /* embedder gone */ }
  };
  
  let mediaPausedByUs: HTMLMediaElement[] = [];
  const setMediaPaused = (paused: boolean): void => {
    const doc = w.document as Document | undefined;
    if (!doc || typeof doc.querySelectorAll !== "function") return;
    if (paused) {
      mediaPausedByUs = [];
      for (const el of doc.querySelectorAll("video, audio")) {
        const m = el as HTMLMediaElement;
        if (m.paused || m.ended) continue;
        try { m.pause(); } catch { /* realm policy */ }
        mediaPausedByUs.push(m);
      }
      return;
    }
    for (const m of mediaPausedByUs.splice(0)) {
      if (m.ended || !m.paused) continue;
      try { void Promise.resolve(m.play()).catch(() => { /* autoplay refused */ }); }
      catch { /* play blocked */ }
    }
  };
  
  const iconCache = new Map<string, { mime: string; bytes: ArrayBuffer } | null>();
  const iconInflight = new Set<string>();
  const iconQueue: string[] = [];
  let iconBusy = false;
  const pumpIcons = (): void => {
    if (iconBusy) return;
    const href = iconQueue.shift();
    if (!href) return;
    iconBusy = true;
    iconInflight.add(href);
    void (async () => {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 8000);
      try {
        const res = await fetch(href, { credentials: "omit", cache: "no-store", signal: ac.signal });
        if (!res.ok) throw new Error("icon http " + res.status);
        const mime = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
        if (!mime.startsWith("image/")) throw new Error("icon mime " + mime);
        const bytes = await res.arrayBuffer();
        if (bytes.byteLength === 0 || bytes.byteLength > 400000) throw new Error("icon size");
        iconCache.set(href, { mime, bytes });
      } catch {
        iconCache.set(href, null);
      } finally {
        clearTimeout(timer);
        iconBusy = false;
        iconInflight.delete(href);
        pumpIcons();
      }
      emit();
    })();
  };
  const emit = (): void => {
    if (!origin || !cur) return;
    const doc = w.document as Document | undefined;
    let title = "";
    let favicon = "";
    try {
      title = doc ? doc.title : "";
      favicon = String((doc?.querySelector('link[rel~="icon"]') as HTMLLinkElement | null)?.href ?? "").slice(0, 2048);
    } catch { /* no readable metadata */ }
    if (favicon && !iconCache.has(favicon) && !iconInflight.has(favicon)) {
      iconQueue.push(favicon);
      pumpIcons();
    }
    const icon = favicon ? iconCache.get(favicon) : undefined;
    post({ lb: "nav", data: { url: cur, title, clientId, favicon, ...(icon ? { faviconMime: icon.mime, faviconBytes: icon.bytes } : {}) } });
  };
  const startHandshake = (): void => {
    if (settled) return;
    if (++attempts > 4) { finish(false); return; }
    cancel = controlQuery({ type: "zl:getEmbedder" }, d => {
      if (settled) return;
      if (!d) { pending.length = 0; startHandshake(); return; }
      if (d?.ok !== true) { finish(false); return; }
      if (d.origin === null) { finish(true); return; }
      if (typeof d.origin !== "string" || !/^https:\/\/[^/]+$/.test(d.origin) ||
          typeof d.url !== "string" || !/^https?:\/\//.test(d.url)) { finish(false); return; }
      try { base = new NativeURL(d.url).origin; } catch { finish(false); return; }
      settled = true;
      cancel();
      origin = d.origin;
      cur = d.url;
      clientId = typeof d.clientId === "string" ? d.clientId : "";
      const open = (p: Popup): void => {
        
        pendingByPid.delete(p.pid);
        if (p.dead) return;
        if (p.top) return post({ lb: "navigateTab", data: { href: p.href } });
        if (!p.href || p.href === "about:blank") {
          post({ lb: "navigate", data: { href: "", newTab: true, blank: true, clientId, pid: p.pid, name: p.name } });
          return;
        }
        let u: URL;
        try { u = new NativeURL(p.href, cur); } catch { return; }
        if (!/^https?:$/.test(u.protocol)) return;
        const send = (href: string) => post({ lb: "navigate", data: { href, newTab: true, clientId, pid: p.pid, name: p.name } });
        const loc = w.location as { origin?: string } | undefined;
        if (u.origin !== loc?.origin) { send(u.href); return; }
        
        if (!u.pathname.startsWith("/__zl_") && !/^[\w-]{12,}$/.test(u.pathname.split("/")[2] ?? "") &&
            !u.searchParams.has("zlNavh")) {
          send(new NativeURL(u.pathname + u.search + u.hash, cur).href);
          return;
        }
        controlQuery({ type: "zl:decodeRoutes", routes: [u.href] }, e => {
          const href = e?.ok === true && e.dests?.[0];
          if (typeof href === "string" && /^https?:\/\//.test(href)) send(u.hash ? href.split("#")[0] + u.hash : href);
        });
      };
      popups.set(w, open);
      facadeRouted.add(w);
      ops.set(w, (op, pid, name, data) => { post({ lb: op, data: Object.assign({ pid, name }, data) }); });
      for (const p of pending.splice(0)) open(p);
      emit();
      onVlocChange((virt: string) => { if (base) { cur = base + virt; emit(); } });
      
      try {
        (w.addEventListener as Window["addEventListener"] | undefined)?.call(
          w as unknown as Window,
          "message",
          ((ev: MessageEvent) => {
            if (ev.origin !== origin || ev.source !== parent) return;
            const d = ev.data as { lb?: string; data?: { pid?: unknown; closed?: unknown; paused?: unknown } } | null;
            if (!d || typeof d.lb !== "string") return;
            if (d.lb === "mediaState" && typeof d.data?.paused === "boolean") {
              setMediaPaused(d.data.paused);
              return;
            }
            if (d.lb !== "popupState" || typeof d.data?.pid !== "string") return;
            const f = byPid.get(d.data.pid);
            if (f && d.data.closed === true) shut.add(f);
          }) as EventListener,
        );
      } catch { /* host state reports are optional */ }
    });
  };
  
  const sw = (navigator as { serviceWorker?: { addEventListener?: (t: string, fn: () => void) => void } })
    .serviceWorker;
  try { sw?.addEventListener?.("controllerchange", () => {
    if (!settled) { cancel(); pending.length = 0; startHandshake(); }
  }); } catch { /* clock retries remain */ }
  startHandshake();
  (w.addEventListener as Window["addEventListener"] | undefined)?.call(w as unknown as Window, "load", emit);
  const MO = (w as { MutationObserver?: typeof MutationObserver }).MutationObserver;
  const doc = w.document as Document | undefined;
  if (typeof MO === "function" && doc) {
    try {
      const mo = new MO(emit);
      if (doc.head) mo.observe(doc.head, { subtree: true, characterData: true, childList: true,
        attributes: true, attributeFilter: ["href", "rel"] });
    } catch { /* changes still ride load and location events */ }
  }
}
