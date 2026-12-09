

import { NAVP } from "./navguard";
import { NativeURL } from "./anchorshim";
import { swc } from "./siteid";


const NAVH = "/__zl_navh__";


const NAVQ = "zlNavh";


const escapeLeading = (p: string): string =>
  p.replace(/^(\/)(\/+)/, (_s: string, one: string, rest: string) => one + "%2F".repeat(rest.length));
const restoreLeading = (p: string): string =>
  p.replace(/^\/((?:%2F)+)/, (_all: string, run: string) => "/" + "/".repeat(run.length / 3));


function navqStrip(search: string): [string, string] | null {
  const raw = search.startsWith("?") ? search.slice(1) : search;
  if (raw === "") return null;
  const parts = raw.split("&");
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].startsWith(NAVQ + "=")) {
      const rest = parts.slice(0, i).concat(parts.slice(i + 1));
      return [parts[i].slice(NAVQ.length + 1), rest.length > 0 ? "?" + rest.join("&") : ""];
    }
  }
  return null;
}


const EMPTY_ANCESTOR_ORIGINS = Object.freeze({
  length: 0,
  item: (_index: number): string | null => null,
  contains: (_s: string): boolean => false,
});


let vlocHook: ((virt: string) => void) | null = null;

export function onVlocChange(cb: (virt: string) => void): void {
  vlocHook = cb;
}

const moved = (v: string): void => {
  try {
    if (vlocHook) vlocHook(v);
  } catch {
    
  }
};

type NativeLoc = {
  href: string;
  origin: string;
  hash: string;
  assign(u: string): void;
  replace(u: string): void;
  reload(): void;
};
type Hist = {
  pushState(s: unknown, t: string, u?: string | null): void;
  replaceState(s: unknown, t: string, u?: string | null): void;
};

export function applyVloc(w: Record<string, unknown>, vpath?: string, originMode?: "virtual", cleanRoutes?: boolean): void {
  const nat = w.location as NativeLoc | undefined;
  if (!nat || w.__zl) return;
  const hist = w.history as Hist | undefined;
  let natUrl: URL;
  try {
    natUrl = new NativeURL(nat.href);
  } catch {
    return;
  }
  
  
  
  if (natUrl.protocol === "about:") {
    const zlAbout = {
      get href(): string {
        return nat.href;
      },
      get baseURI(): string {
        return nat.href;
      },
      get pathname(): string {
        return natUrl.pathname;
      },
      set pathname(v: string) {
        try {
          (nat as unknown as { pathname?: string }).pathname = v;
        } catch {
          /* a sealed location keeps the native value */
        }
      },
      get search(): string {
        return natUrl.search;
      },
      get hash(): string {
        return nat.hash;
      },
      set hash(v: string) {
        try {
          (nat as { hash: string }).hash = v;
        } catch {
          /* a sealed location keeps the native hash */
        }
      },
      origin: natUrl.origin,
      protocol: natUrl.protocol,
      host: natUrl.host,
      hostname: natUrl.hostname,
      port: natUrl.port,
      ancestorOrigins: EMPTY_ANCESTOR_ORIGINS,
      assign(u: string): void {
        nat.assign(String(u));
      },
      replace(u: string): void {
        nat.replace(String(u));
      },
      reload(): void {
        nat.reload();
      },
      toString(): string {
        return nat.href;
      },
    };
    try {
      Object.defineProperty(w, "__zl", { value: zlAbout, configurable: true });
    } catch {
      /* a sealed realm keeps the native location view */
    }
    return;
  }
  const navq = navqStrip(natUrl.search);
  const navpCut = natUrl.pathname.indexOf(NAVP);
  const entry =
    navpCut > 0 ? natUrl.pathname.slice(0, navpCut) : natUrl.pathname;
  
  if (entry.length < 2 && navq === null && !cleanRoutes) return;
  const origin = natUrl.origin;

  
  const voUrl = (): URL | null => {
    if (originMode !== "virtual") return null;
    const m = w.__zlVO;
    if (typeof m !== "string" || m === "") return null;
    try {
      const u = new NativeURL(m);
      return /^https?:$/.test(u.protocol) ? u : null;
    } catch {
      return null;
    }
  };
  const vOrigin = (): string => voUrl()?.origin ?? origin;

  
  const fromNative = (u: URL): string | null => {
    const pn = u.pathname;
    
    const qs = navqStrip(u.search);
    if (qs !== null && !pn.startsWith(NAVH + "/") && pn.indexOf(NAVP + "/") < 0) {
      
      return restoreLeading(pn) + qs[1] + u.hash;
    }
    if (pn.startsWith(NAVH + "/")) {
      const tail = pn.slice(NAVH.length + 1);
      const slash = tail.indexOf("/");
      const rest = slash < 0 ? "/" : tail.slice(slash);
      
      const tcut = rest.indexOf(NAVP);
      if (tcut >= 0) {
        try {
          const seg = rest.slice(tcut + NAVP.length);
          let d = decodeURIComponent(
            (seg.startsWith("/") ? seg.slice(1) : seg).split("#")[0],
          );
          if (d.charAt(0) === "/") {
            
            const emb = d.indexOf(NAVP);
            if (emb >= 0) d = d.slice(0, emb);
            return u.hash ? d + u.hash : d;
          }
        } catch {
          /* an undecodable tail falls to the visible path */
        }
      }
      
      return restoreLeading(rest) + u.search + u.hash;
    }
    const cut = pn.indexOf(NAVP + "/");
    if (cut > 0) {
      let d: string;
      try {
        d = decodeURIComponent(pn.slice(cut + NAVP.length + 1));
      } catch {
        return null;
      }
      if (d.charAt(0) !== "/") return null;
      
      const emb = d.indexOf(NAVP);
      if (emb >= 0) d = d.slice(0, emb);
      
      return u.hash ? d.split("#")[0] + u.hash : d;
    }
    return null;
  };

  
  let cur =
    typeof vpath === "string" && vpath.startsWith("/")
      ? vpath
      : fromNative(natUrl) ?? natUrl.pathname + natUrl.search + natUrl.hash;
  
  if (typeof vpath === "string" && vpath.startsWith("/") && !vpath.includes("#") && natUrl.hash) {
    cur = cur.split("#")[0] + natUrl.hash;
  }

  
  const toVirtual = (v: string): string | null => {
    const s = String(v);
    if (s === "") return null;
    if (s.charAt(0) === "#") return cur.split("#")[0] + s;
    let u: URL;
    try {
      u = new NativeURL(s, "http://v" + cur);
    } catch {
      return null;
    }
    if (!/^https?:$/.test(u.protocol)) return null;
    
    const lead = s.replace(/^[\u0000-\u0020]+/, "");
    if (
      (/^[a-z][a-z0-9+.-]*:/i.test(lead) || /^[\\/][\\/]/.test(lead)) &&
      u.origin !== origin &&
      u.origin !== vOrigin()
    ) {
      return null;
    }
    
    if (
      u.pathname.startsWith(NAVH + "/") ||
      u.pathname.indexOf(NAVP + "/") > 0 ||
      navqStrip(u.search) !== null
    ) {
      try {
        const dec = fromNative(new NativeURL("http://v" + u.pathname + u.search + u.hash));
        if (dec !== null) return dec;
      } catch {
        /* fall through to the plain-path read */
      }
    }
    return u.pathname + u.search + u.hash;
  };

  
  const anchor = (virt: string): string => {
    if (navq === null && !cleanRoutes) return entry + NAVP + "/" + encodeURIComponent(virt);
    if (navq === null) {
      
      const hashCut0 = virt.indexOf("#");
      const base0 = hashCut0 >= 0 ? virt.slice(0, hashCut0) : virt;
      const hash0 = hashCut0 >= 0 ? virt.slice(hashCut0) : "";
      const qCut0 = base0.indexOf("?");
      const path0 = qCut0 >= 0 ? base0.slice(0, qCut0) : base0;
      let query0 = qCut0 >= 0 ? base0.slice(qCut0) : "";
      for (let strip = navqStrip(query0); strip !== null; strip = navqStrip(query0)) {
        query0 = strip[1];
      }
      const clean = escapeLeading(path0) + query0 + hash0;
      try {
        
        swc()?.postMessage({ type: "zl:navRecord", url: clean });
      } catch {  }
      return clean;
    }
    const hashCut = virt.indexOf("#");
    const base = hashCut >= 0 ? virt.slice(0, hashCut) : virt;
    const hash = hashCut >= 0 ? virt.slice(hashCut) : "";
    
    const qCut = base.indexOf("?");
    const path = qCut >= 0 ? base.slice(0, qCut) : base;
    
    let query = qCut >= 0 ? base.slice(qCut) : "";
    for (let strip = navqStrip(query); strip !== null; strip = navqStrip(query)) {
      query = strip[1];
    }
    return escapeLeading(path) + query + (query ? "&" : "?") + NAVQ + "=" + navq[0] + hash;
  };

  
  let servedVbase: string | null = null;
  let servedHrefRaw: string | null = null;
  const firstBaseHref = (): string | null => {
    try {
      const doc = w.document as Document | undefined;
      if (!doc || typeof doc.querySelectorAll !== "function") return null;
      for (const el of doc.querySelectorAll("base")) {
        const h = el.getAttribute("href");
        if (h) return h;
      }
    } catch {
      /* no DOM access: the spec default below */
    }
    return null;
  };
  
  const resolveBase = (raw: string): string => {
    const s = String(raw);
    let u: URL;
    try {
      u = new NativeURL(s, "http://v" + cur);
    } catch {
      return cur;
    }
    const lead = s.replace(/^[\u0000-\u0020]+/, "");
    if (
      (/^[a-z][a-z0-9+.-]*:/i.test(lead) || /^[\\/][\\/]/.test(lead)) &&
      u.origin !== origin
    ) {
      return s;
    }
    if (u.pathname.startsWith(NAVH + "/") || u.pathname.indexOf(NAVP + "/") > 0) {
      try {
        const dec = fromNative(
          new NativeURL("http://v" + u.pathname + u.search + u.hash),
        );
        if (dec !== null) return dec;
      } catch {
        /* fall through to the plain-path read */
      }
    }
    return u.pathname + u.search + u.hash;
  };
  const vbaseOf = (): string => {
    try {
      const raw = firstBaseHref();
      if (raw === null) return vOrigin() + cur;
      if (servedVbase !== null) {
        if (servedHrefRaw === null) servedHrefRaw = raw;
        if (raw === servedHrefRaw) return vOrigin() + servedVbase;
      }
      const resolved = resolveBase(raw);
      
      if (/^[a-z][a-z0-9+.-]*:/i.test(resolved)) return resolved;
      return vOrigin() + resolved;
    } catch {
      return vOrigin() + cur;
    }
  };
  {
    const ns = (w.navigator as
      | { serviceWorker?: { addEventListener?: (t: string, f: (ev: MessageEvent) => void) => void } }
      | undefined)?.serviceWorker;
    if (ns && typeof ns.addEventListener === "function") {
      ns.addEventListener("message", (ev: MessageEvent) => {
        const d = ev.data as { type?: unknown; vbase?: unknown } | null;
        if (!d || d.type !== "zl:vbase") return;
        const vb = d.vbase;
        if (typeof vb === "string" && vb.startsWith("/")) servedVbase = vb;
        if (servedHrefRaw === null && firstBaseHref() !== null) {
          servedHrefRaw = firstBaseHref();
        }
      });
    }
  }

  const go = (v: string, replace: boolean): void => {
    const s = String(v);
    if (s === "") return;
    if (s.charAt(0) === "#") {
      
      try {
        if (replace) nat.replace(s);
        else (nat as { hash: string }).hash = s;
      } catch {
        /* a sealed location keeps the native hash */
      }
      return;
    }
    const virt = toVirtual(s);
    if (virt === null) {
      
      if (replace) nat.replace(s);
      else nat.assign(s);
      return;
    }
    const t = anchor(virt);
    if (replace) nat.replace(t);
    else nat.assign(t);
  };

  if (hist) {
    for (const m of ["pushState", "replaceState"] as const) {
      const O = hist[m];
      if (typeof O !== "function") continue;
      hist[m] = function (st: unknown, t: string, u?: string | null) {
        if (u == null || u === "") return O.call(hist, st, t, u);
        const virt = toVirtual(String(u));
        if (virt === null) return O.call(hist, st, t, u);
        cur = virt;
        moved(virt);
        return O.call(hist, st, t, anchor(virt));
      };
    }
  }

  
  const sync = (): void => {
    let u: URL;
    try {
      u = new NativeURL(nat.href);
    } catch {
      return;
    }
    const p = fromNative(u);
    if (p !== null) {
      cur = p;
      moved(p);
      return;
    }
    
    cur = cur.split("#")[0] + u.hash;
  };
  const AE = w.addEventListener as
    | ((t: string, fn: () => void) => void)
    | undefined;
  if (typeof AE === "function") {
    AE.call(w, "popstate", sync);
    AE.call(w, "hashchange", sync);
  }

  /* The location-like view the #235 renames read. */
  
  const RL_KEY = "zl:reload-guard";
  const RL_WINDOW_MS = 15_000;
  const readReloadGuard = (): { v: string; t: number } | null => {
    try {
      const raw = (w.sessionStorage as Storage | undefined)?.getItem(RL_KEY);
      if (!raw) return null;
      const o = JSON.parse(raw) as { v?: unknown; t?: unknown };
      if (typeof o.v === "string" && typeof o.t === "number") return { v: o.v, t: o.t };
    } catch { /* sandboxed or sealed: guard disabled */ }
    return null;
  };
  const writeReloadGuard = (v: string, t: number): void => {
    try {
      (w.sessionStorage as Storage | undefined)?.setItem(RL_KEY, JSON.stringify({ v, t }));
    } catch { /* sandboxed: guard disabled */ }
  };
  
  writeReloadGuard(cur, Date.now());

  const zl = {
    get href(): string {
      return vOrigin() + cur;
    },
    
    get baseURI(): string {
      return vbaseOf();
    },
    set href(v: string) {
      go(v, false);
    },
    get pathname(): string {
      return new NativeURL("http://v" + cur).pathname;
    },
    
    set pathname(v: string) {
      let u: URL;
      try {
        u = new NativeURL(String(v), "http://v" + cur);
      } catch {
        return;
      }
      const c = new NativeURL("http://v" + cur);
      go(u.pathname + c.search + c.hash, false);
    },
    get search(): string {
      return new NativeURL("http://v" + cur).search;
    },
    
    set search(v: string) {
      const c = new NativeURL("http://v" + cur);
      const q = v === "" ? "" : v.startsWith("?") ? v : "?" + v;
      go(c.pathname + q + c.hash, false);
    },
    get hash(): string {
      return new NativeURL("http://v" + cur).hash;
    },
    
    set hash(v: string) {
      const h = v.startsWith("#") ? v : "#" + v;
      cur = cur.split("#")[0] + h;
      moved(cur);
      try {
        (nat as { hash: string }).hash = h;
      } catch {
        /* a sealed location keeps the native hash */
      }
    },
    
    get origin(): string {
      return vOrigin();
    },
    get protocol(): string {
      return voUrl()?.protocol ?? natUrl.protocol;
    },
    get host(): string {
      return voUrl()?.host ?? natUrl.host;
    },
    get hostname(): string {
      return voUrl()?.hostname ?? natUrl.hostname;
    },
    get port(): string {
      return voUrl()?.port ?? natUrl.port;
    },
    
    get ancestorOrigins(): typeof EMPTY_ANCESTOR_ORIGINS {
      return EMPTY_ANCESTOR_ORIGINS;
    },
    assign(u: string): void {
      go(u, false);
    },
    replace(u: string): void {
      go(u, true);
    },
    reload(): void {
      
      const self = (w as Record<string, unknown>).__zlSelfReload === true;
      if (self) {
        try { delete (w as Record<string, unknown>).__zlSelfReload; } catch { /* sealed realm */ }
        const g = readReloadGuard();
        const now = Date.now();
        if (g !== null && g.v === cur && now - g.t >= 0 && now - g.t < RL_WINDOW_MS) {
          try { console.warn("[zl] engine self-reload of unchanged URL paused (#830)"); } catch { /* sealed console */ }
          return;
        }
      }
      writeReloadGuard(cur, Date.now());
      nat.reload();
    },
    toString(): string {
      return vOrigin() + cur;
    },
  };
  
  try {
    const LP = (w as { Location?: { prototype?: object } }).Location?.prototype;
    if (LP) Object.setPrototypeOf(zl, LP);
  } catch {
    
  }
  try {
    Object.defineProperty(w, "__zl", { value: zl, configurable: true });
  } catch {
    /* a sealed realm keeps the native location view */
  }
}
/**
 * #843 gsign: the rewriter wraps ancestor-rooted location object reads
 * (top.location, x.parent.location) in __zlAncLoc(<receiver>). The
 * native cross-origin Location answers the object read but throws on
 * every property read, and the sign-in evidence collector records that
 * failure. The helper answers property reads from the realm's own
 * virtual view (same-origin parity: top.location.href ===
 * location.href) and forwards navigation writes and methods to the
 * real ancestor. Same-origin ancestors and non-window receivers keep
 * their native location; a realm without a virtual view falls back to
 * native reads.
 */
export function applyAncLoc(w: Record<string, unknown>): void {
  if (typeof w.__zlAncLoc === "function") return;
  const ancLoc = (win: unknown): unknown => {
    const real = (win as { location?: unknown }).location;
    const view = w.__zl;
    if (win === w) return view ?? real;
    if (view === undefined || real === view) return real;
    let same = false;
    try {
      void (real as { href?: unknown }).href;
      same = true;
    } catch {
      same = false;
    }
    if (same) return real;
    return new Proxy(real as Record<string | symbol, unknown>, {
      get(t, k): unknown {
        if (k === "assign" || k === "replace" || k === "reload") {
          const f = (t as Record<string, (...a: unknown[]) => unknown>)[k];
          return (...a: unknown[]): unknown => f(...a);
        }
        if (k in (view as object)) {
          return (view as Record<string | symbol, unknown>)[k];
        }
        try {
          const nv = (t as Record<string | symbol, unknown>)[k];
          return typeof nv === "function"
            ? (nv as (...a: unknown[]) => unknown).bind(t)
            : nv;
        } catch {
          return undefined;
        }
      },
      set(t, k, v): boolean {
        (t as Record<string | symbol, unknown>)[k] = v;
        return true;
      },
    });
  };
  try {
    Object.defineProperty(w, "__zlAncLoc", {
      value: ancLoc,
      writable: true,
      configurable: true,
    });
  } catch {
    /* a sealed realm keeps native ancestor reads */
  }
}
