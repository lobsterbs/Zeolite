

import { applyReemit, mintRoute } from "./mint";
import { applyCookie } from "./cookie";
import { applyIsolation } from "./isolation";
import { applyStorage } from "./storage";
import { applySenderShim } from "./postmsg";
import { anchorVirtual, NativeURL } from "./anchorshim";
import { embedPopup, popupFacade } from "./embedsync";

export const NAV = "/__zl_nav__";

export const NAVP = "/__zl_prel__";


export const SWEEP_MAX_ELEMENTS = 8192;
export const SWEEP_MAX_ROOTS = 64;


const RW_REALMS = new WeakSet<object>();
const RW_PRELUDE_DONE = new WeakSet<object>();
/* #842: guarded docs are tracked module-wide so a realm armed
   synchronously through the iframe getter is not re-armed (and its
   fetch hook re-clobbered over page wrappers) by the async MO/load
   path from another navguard closure. */
const GUARDED_DOCS = new WeakSet<object>();
/* #840: also define __zl for sentinel-renamed location reads.
   #841: alias-receiver location reads (X.window.location -> the
   Symbol.for("__zlLocation") dispatch key) are installed server-side by
   zlrw.ts into the rewritten body, so this prelude stays small. */
const RW_PRELUDE =
  "<script>try{window.__zlAnc=(function(){var w=window;for(;;){var p;try{p=w.parent}catch(e){break}if(!p||p===w)break;try{void p.document}catch(e){break}w=p}return w})()}catch(e){}try{if(!window.__zl){var a=window.__zlAnc;window.__zl=(a&&a.__zl)||window.location}}catch(e){}</script>";
const RW_SCRIPT_RE = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
const RW_SRC_RE = /\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const RW_TYPE_RE = /\stype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;




function ownOriginPath(v: string, origin: string): string | null {
  let u: URL;
  try {
    u = new NativeURL(v);
  } catch {
    return null;
  }
  
  return /^https?:$/.test(u.protocol) && u.origin === origin ? u.pathname + u.search : null;
}

export const navExcluded = (v: string, engPrefix?: string): boolean =>
  !v ||
  (!!engPrefix && v.startsWith(engPrefix)) ||
  v[0] === "#" ||
  v.startsWith("//") ||
  v.startsWith("/__zl_") ||
  v === "/bootstrap.js" ||
  
  v === "/evalrw.js" ||
  v === "/rewriter_wasm.js" ||
  v === "/rewriter_wasm_bg.wasm" ||
  v.startsWith("/zlsw") ||
  v.startsWith("/libcurl") ||
  v.startsWith("/zl-") ||
  /^[a-z][a-z0-9+.-]*:/i.test(v);


export const tokenShaped = (v: string): boolean => {
  const seg = v.split("/")[2] ?? "";
  return /^[\w-]{12,}$/.test(seg);
};


export function navqToken(search: string): string | null {
  const m = /(?:^|[?&])zlNavh=([^&#]+)/.exec(search);
  return m ? m[1] : null;
}


export function makeRel(
  routePath: string | undefined,
  origin: string,
  navq?: string | null,
): (v: string) => string | null {
  const engPrefix = routePath?.match(/^\/[^\/]+\//)?.[0];
  
  const navArm =
    !!navq &&
    !!routePath &&
    routePath !== "/" &&
    !navExcluded(routePath) &&
    !tokenShaped(routePath) &&
    routePath.indexOf(NAVP + "/") < 0;
  return (v: string): string | null => {
    
    const s = String(v);
    const p = ownOriginPath(s, origin) ?? s;
    if (
      !routePath ||
      (!engPrefix && !navArm) ||
      navExcluded(p, engPrefix) ||
      tokenShaped(p) ||
      p.indexOf(NAVP + "/") >= 0
    )
      return null;
    
    const cut = p.indexOf("#");
    const body = cut < 0 ? p : p.slice(0, cut);
    const tail = cut < 0 ? "" : p.slice(cut);
    return (
      routePath +
      NAVP +
      "/" +
      encodeURIComponent(body) +
      
      (navArm ? "?zlNavh=" + navq + tail : tail)
    );
  };
}


function navB64u(s: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(s)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}


export function navEncode(u: string): string {
  
  const cut = u.indexOf("#");
  const body = cut < 0 ? u : u.slice(0, cut);
  const tail = cut < 0 ? "" : u.slice(cut);
  return NAV + "/" + navB64u(body) + tail;
}

type AnyRecord = Record<string, any>;

export function applyNavGuard(
  w: Record<string, unknown>,
  loc: string,
  engineOrigin: string,
  
  site?: string,
): void {
  
  const destAbs = (v: string): string | null => {
    let u: URL;
    try {
      u = new NativeURL(String(v), loc);
    } catch {
      return null;
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if (u.origin === engineOrigin) return null;
    return u.href;
  };
  /* The synchronous fallback every mint failure degrades to. */
  const rewire = (v: string): string => {
    const d = destAbs(v);
    return d === null ? String(v) : navEncode(d);
  };
  
  let ownRoutePath: string | undefined;
  let ownNavq: string | null = null;
  try {
    const own = new NativeURL(loc);
    ownRoutePath = own.pathname;
    
    ownNavq = navqToken(own.search);
  } catch {
    
  }
  const navRel = makeRel(ownRoutePath, engineOrigin, ownNavq);
  
  const raw = new WeakMap<object, Record<string, string>>();
  
  type Mode = "sync" | "swap" | "defer";
  const mintUp = (
    el: AnyRecord,
    key: string,
    wrote: string,
    dest: string,
    write: (v: string) => void,
  ): void => {
    mintRoute(dest, true).then((route) => {
      if (raw.get(el)?.[key] !== wrote) return;
      try {
        write(route ?? navEncode(dest));
      } catch {
        /* a newer write owns the element */
      }
    });
  };
  const guardProp = (
    proto: AnyRecord,
    prop: string,
    mode: Mode,
    nav: boolean,
    xf?: (el: AnyRecord, v: string) => string,
  ): void => {
    const d = Object.getOwnPropertyDescriptor(proto, prop);
    if (!d || !d.set || !d.get) return;
    Object.defineProperty(proto, prop, {
      configurable: true,
      enumerable: true,
      get(this: AnyRecord) {
        const rw = raw.get(this)?.[prop];
        if (rw !== undefined) return rw;
        const n = d.get!.call(this);
        
        if (mode === "swap") {
          const v = anchorVirtual(n);
          if (v !== undefined) return v;
        }
        return n;
      },
      set(this: AnyRecord, v: string) {
        const s = String(v);
        const m = raw.get(this);
        if (m) m[prop] = s;
        else raw.set(this, { [prop]: s });
        if (xf) {
          d.set!.call(this, xf(this, s));
          return;
        }
        const dest = destAbs(s);
        if (dest === null) {
          d.set!.call(this, nav ? navRel(s) ?? s : s);
          return;
        }
        if (mode === "defer") d.set!.call(this, "");
        else d.set!.call(this, navEncode(dest));
        mintUp(this, prop, s, dest, (r) => d.set!.call(this, r));
      },
    });
  };
  const guardAttr = (
    proto: AnyRecord,
    attr: string,
    mode: Mode,
    nav: boolean,
    xf?: (el: AnyRecord, v: string) => string,
  ): void => {
    const O = proto.setAttribute;
    if (typeof O !== "function") return;
    
    proto.setAttribute = function (this: AnyRecord, n: string, v: string) {
      const hit = String(n).toLowerCase() === attr;
      if (!hit) return O.call(this, n, v);
      const s = String(v);
      const m = raw.get(this);
      if (m) m[attr] = s;
      else raw.set(this, { [attr]: s });
      if (xf) return O.call(this, n, xf(this, s));
      const dest = destAbs(s);
      if (dest === null) return O.call(this, n, nav ? navRel(s) ?? s : s);
      if (mode === "defer") O.call(this, n, "");
      else O.call(this, n, navEncode(dest));
      mintUp(this, attr, s, dest, (r) => O.call(this, n, r));
    };
  };
  
  const safe = (f: () => void) => {
    try {
      f();
    } catch {
      /* hook stays native */
    }
  };
  
  const FORM_PROTO = w.HTMLFormElement as AnyRecord | undefined;
  const FORM_SET = FORM_PROTO
    ? (FORM_PROTO.prototype.setAttribute as (
        this: AnyRecord,
        n: string,
        v: string,
      ) => void)
    : undefined;
  
  const table: Array<[AnyRecord | undefined, string, "swap" | "defer", boolean]> = [
    [w.HTMLAnchorElement as AnyRecord, "href", "swap", true],
    [w.HTMLAreaElement as AnyRecord, "href", "swap", true],
    [w.HTMLIFrameElement as AnyRecord, "src", "defer", true],
    [w.HTMLFormElement as AnyRecord, "action", "defer", true],
    [w.HTMLLinkElement as AnyRecord, "href", "defer", false],
  ];
  for (const [C, prop, mode, nav] of table) {
    if (!C) continue;
    const proto = C.prototype;
    safe(() => guardProp(proto, prop, mode, nav));
    safe(() => guardAttr(proto, prop, mode, nav));
  }
  
  const rewireSrcdocText = (v: string): string =>
    v.replace(
      /(\s(?:href|src|action|formaction|poster|background|cite|data)\s*=\s*)("[^"]*"|'[^']*'|[^\s"'>]+)/gi,
      (_m: string, p: string, val: string) => {
        if (val.length > 1 && (val[0] === '"' || val[0] === "'"))
          return p + val[0] + rewire(val.slice(1, -1)) + val[0];
        return p + rewire(val);
      },
    );
  
  const rewireSrcdoc = (v: string): string => {
    let out = "";
    let last = 0;
    for (const m of v.matchAll(/(<script\b[^>]*>)[\s\S]*?<\/script\s*>/gi)) {
      const at = m.index ?? 0;
      out += rewireSrcdocText(v.slice(last, at));
      const open = m[1];
      out += rewireSrcdocText(open) + m[0].slice(open.length);
      last = at + m[0].length;
    }
    return out + rewireSrcdocText(v.slice(last));
  };
  const IFR = w.HTMLIFrameElement as AnyRecord | undefined;
  if (IFR) {
    safe(() => guardProp(IFR.prototype, "srcdoc", "sync", false, (_el, v) => rewireSrcdoc(v)));
    safe(() => guardAttr(IFR.prototype, "srcdoc", "sync", false, (_el, v) => rewireSrcdoc(v)));
    
    let ing = false;
    for (const prop of ["contentWindow", "contentDocument"]) {
      safe(() => {
        const d = Object.getOwnPropertyDescriptor(IFR.prototype, prop);
        if (!d || !d.get) return;
        Object.defineProperty(IFR.prototype, prop, {
          configurable: true,
          enumerable: true,
          get(this: AnyRecord) {
            if (!ing) {
              ing = true;
              try {
                guardChild(this);
              } finally {
                ing = false;
              }
            }
            return d.get!.call(this);
          },
        });
      });
    }
  }
  
  const META = w.HTMLMetaElement as AnyRecord | undefined;
  if (META) {
    const rewireMeta = (el: AnyRecord, v: string): string =>
      String(el.httpEquiv ?? "").toLowerCase() === "refresh"
        ? v.replace(
            /(url\s*=\s*)(["']?)([^"']*)\2/i,
            (_m: string, p: string, q: string, u: string) => p + q + rewire(u) + q,
          )
        : v;
    safe(() => guardProp(META.prototype, "content", "sync", false, rewireMeta));
    safe(() => guardAttr(META.prototype, "content", "sync", false, rewireMeta));
  }
  
  const sriGuard = (C: AnyRecord | undefined): void => {
    const proto = C && C.prototype;
    if (!proto) return;
    const d = Object.getOwnPropertyDescriptor(proto, "integrity");
    if (d && d.set && d.get) {
      Object.defineProperty(proto, "integrity", {
        configurable: true,
        enumerable: true,
        get(this: AnyRecord) {
          return raw.get(this)?.["integrity"] ?? d.get!.call(this);
        },
        set(this: AnyRecord, v: string) {
          const s = String(v);
          const m = raw.get(this);
          if (m) m["integrity"] = s;
          else raw.set(this, { integrity: s });
        },
      });
    }
    const O = proto.setAttribute;
    if (typeof O !== "function") return;
    proto.setAttribute = function (this: AnyRecord, n: string, v: string) {
      if (String(n).toLowerCase() !== "integrity") return O.call(this, n, v);
      const s = String(v);
      const m = raw.get(this);
      if (m) m["integrity"] = s;
      else raw.set(this, { integrity: s });
    };
  };
  safe(() => sriGuard(w.HTMLScriptElement as AnyRecord | undefined));
  safe(() => sriGuard(w.HTMLLinkElement as AnyRecord | undefined));

  const OW = w.open;
  if (typeof OW === "function") {
    safe(() => {
      w.open = function (this: AnyRecord, u?: string | URL, t?: string, f?: string) {
        const s = u == null ? undefined : typeof u === "string" ? u : u.href;
        
        if (s != null && /^_(top|parent)$/i.test(t ?? "")) {
          const d = destAbs(s);
          if (d !== null && embedPopup(w, d, () => {
            try { (OW as AnyRecord).call(this, navEncode(d), t, f); } catch { /* refused */ }
          }, true)) {
            return ((/^_top$/i.test(t ?? "") ? w.top : w.parent) as unknown) ?? null;
          }
        }
        if (!/^_(self|top|parent)$/i.test(t ?? "") &&
            embedPopup(w, s ?? "", () => (OW as AnyRecord).call(this, s == null ? u : rewire(s), t, f), false,
              t == null || t[0] === "_" ? "" : t))
            return popupFacade(w);
        if (s == null) return (OW as AnyRecord).call(this, u, t, f);
        const d = destAbs(s);
        if (!d) return (OW as AnyRecord).call(this, rewire(s), t, f);
        
        try {
          return (OW as AnyRecord).call(this, navEncode(d), t, f);
        } catch {
          /* a window that refuses the popup stays contained */
          return null;
        }
      };
    });
  }
  
  const AE = w.addEventListener as
    | ((t: string, fn: (e: Event) => void, c?: boolean) => void)
    | undefined;
  if (typeof AE === "function") {
    
    const driven = new WeakSet<object>();
    const drivePopup = (ev: Event): void => {
      const e = ev as MouseEvent;
      if (e.defaultPrevented) return;
      const btn = e.button ?? 0;
      if (btn !== 0 && btn !== 1) return;
      let n = e.target as AnyRecord | null;
      while (n && String(n.tagName ?? "").toUpperCase() !== "A")
        n = (n.parentNode as AnyRecord | null) ?? null;
      if (!n) return;
      const href = String(n.href ?? "");
      if (!href) return;
      const tgt = String(n.target ?? "").toLowerCase();
      const popup =
        tgt === "_blank" || btn === 1 || e.ctrlKey || e.metaKey || e.shiftKey;
      if (!popup && tgt !== "_top" && tgt !== "_parent") return;
      if (driven.has(n)) { ev.preventDefault(); return; }
      if (popup && embedPopup(w, href, () => {
        if (typeof OW === "function") (OW as AnyRecord).call(w, rewire(href), "_blank", "noopener");
      }, false, tgt[0] === "_" ? "" : tgt)) {
        ev.preventDefault();
        driven.add(n);
        setTimeout(() => driven.delete(n));
        return;
      }
      const d = destAbs(href);
      if (d === null) return;
      
      ev.preventDefault();
      if (driven.has(n)) return;
      driven.add(n);
      if (popup) {
        
        const rel = String(n.rel ?? "");
        const keepOpener = /(^|\s)opener(\s|$)/i.test(rel);
        const feats = keepOpener ? "" : /no(open|referr)er/i.test(rel) || tgt === "_blank" ? "noopener" : "";
        const name = tgt === "_blank" ? "_blank" : "";
        if (typeof OW === "function") {
          try {
            (OW as AnyRecord).call(w, navEncode(d), name, feats);
          } catch {
            /* a window that refuses the popup stays contained */
          }
        }
        setTimeout(() => driven.delete(n));
        return;
      }
      const driveNative = (): void => {
        mintRoute(d, true).then((route) => {
          const r = route ?? navEncode(d);
          try {
            driven.delete(n);
            const tw =
              tgt === "_top"
                ? (w.top as AnyRecord | undefined)
                : tgt === "_parent"
                  ? (w.parent as AnyRecord | undefined)
                  : w;
            const l = tw && (tw.location as { href: string } | undefined);
            if (l) l.href = r;
          } catch {
            /* a closed or cross-origin window cannot be driven */
          }
        });
      };
      
      embedPopup(w, d, driveNative, true) || driveNative();
    };
    safe(() => AE.call(w, "click", drivePopup, true));
    safe(() => AE.call(w, "auxclick", drivePopup, true));
  }
  
  const loadHooked = new WeakSet<object>();
  
  const armRwRealm = (w0: AnyRecord, engineOrigin: string): void => {
    
    let w = w0;
    try {
      const dv = w0.document && (w0.document as AnyRecord).defaultView;
      if (dv && dv !== w0) w = dv as AnyRecord;
    } catch {
      /* keep the passed window */
    }
    if (RW_REALMS.has(w) || RW_REALMS.has(w0)) return;
    RW_REALMS.add(w);
    RW_REALMS.add(w0);
    try {
      if (w.top !== w) {
        const D = w.Document as AnyRecord | undefined;
        const proto = D && (D.prototype as AnyRecord | undefined);
        if (proto && typeof proto.write === "function") {
          const XHR = w.XMLHttpRequest ?? XMLHttpRequest;
          
          const rwSync = (method: string, url: string, body: string | null): { status: number; text: string } | null => {
            try {
              const x = new XHR();
              x.open(method, url, false);
              if (body !== null) x.setRequestHeader("Content-Type", "text/plain; charset=utf-8");
              x.send(body);
              return { status: x.status, text: x.responseText };
            } catch {
              return null;
            }
          };
          const rwEsc = (s: string): string => s.replace(/<\/script/gi, "<\\/script");
          const rwScript = (m: string, attrs: string, body: string): string => {
            const srcM = RW_SRC_RE.exec(attrs);
            const src = srcM ? String(srcM[1] ?? srcM[2] ?? srcM[3] ?? "") : "";
            if (src) {
              
              if (!/^blob:|^data:/i.test(src)) return m;
              const got = rwSync("GET", src, null);
              if (!got || got.status !== 200) return m;
              const post = rwSync("POST", engineOrigin + "/zl-rw/", got.text);
              if (!post || post.status !== 200) return m;
              return "<script>" + rwEsc(post.text) + "</script>";
            }
            /* Inline body: module and non-JS types stay native. */
            const typeM = RW_TYPE_RE.exec(attrs);
            const type = typeM ? String(typeM[1] ?? typeM[2] ?? typeM[3] ?? "") : "";
            if (type && !/javascript/i.test(type)) return m;
            const post = rwSync("POST", engineOrigin + "/zl-rw/", body);
            if (!post || post.status !== 200) return m;
            return "<script" + attrs + ">" + rwEsc(post.text) + "</script>";
          };
          const rwChunk = (chunk: string): string => {
            try {
              return chunk.replace(RW_SCRIPT_RE, (m, attrs, body) => rwScript(m, String(attrs), String(body)));
            } catch {
              return chunk;
            }
          };
          const wrap = (orig: (...args: string[]) => void) => function (this: unknown, ...args: string[]) {
            let pre = "";
            if (!RW_PRELUDE_DONE.has(w)) {
              RW_PRELUDE_DONE.add(w);
              pre = RW_PRELUDE;
            }
            return orig.call(this, pre + rwChunk(args.join("")));
          };
          proto.write = wrap(proto.write);
          if (typeof proto.writeln === "function") proto.writeln = wrap(proto.writeln);
        }
      }
    } catch {
      /* fail closed: the realm keeps native write */
    }
    
    try {
      const IFR = w.HTMLIFrameElement as AnyRecord | undefined;
      if (IFR) {
        let ing = false;
        for (const prop of ["contentWindow", "contentDocument"]) {
          const d = Object.getOwnPropertyDescriptor(IFR.prototype, prop);
          if (!d || !d.get || (d.get as AnyRecord).__zlRwArm) continue;
          const orig = d.get;
          const ng = function (this: AnyRecord) {
            const r = orig.call(this);
            if (!ing) {
              ing = true;
              try {
                
                const cw = this.contentDocument?.defaultView ?? this.contentWindow;
                if (cw) armRwRealm(cw as AnyRecord, engineOrigin);
                /* #842: arm the child's fetch/nav shims now, before any
                   docwrite'd script installs its own fetch wrapper; the
                   async MO/load path lands after those scripts and would
                   install the reemit hook over them as outermost. */
                guardChild(this);
              } catch {
                /* cross-origin child: nothing to arm */
              } finally {
                ing = false;
              }
            }
            return r;
          };
          (ng as AnyRecord).__zlRwArm = true;
          Object.defineProperty(IFR.prototype, prop, {
            configurable: true,
            enumerable: true,
            get: ng,
          });
        }
      }
    } catch {
      
    }
  };
  const guardChild = (el: AnyRecord): void => {
    if (typeof el.addEventListener !== "function") return;
    if (!loadHooked.has(el)) {
      loadHooked.add(el);
      try {
        el.addEventListener("load", () => guardChild(el));
      } catch {
        
      }
    }
    
    try {
      
      const cw = (el.contentDocument?.defaultView ?? el.contentWindow) as AnyRecord | undefined;
      if (cw) armRwRealm(cw, engineOrigin);
    } catch {
      /* cross-origin child: nothing to arm */
    }
    const win = el.contentWindow as AnyRecord | undefined;
    let doc: AnyRecord | undefined;
    try {
      doc = el.contentDocument as AnyRecord | undefined;
    } catch {
      return;
    }
    if (!win || !doc || GUARDED_DOCS.has(doc)) return;
    try {
      if (win.__ZL) return;
    } catch {
      return; /* cross-origin window: any property access throws */
    }
    GUARDED_DOCS.add(doc);
    try {
      applyNavGuard(win, String(doc.baseURI ?? loc), engineOrigin);
      
      let routePath: string | undefined;
      let parentNavq: string | null = null;
      try {
        
        const pu = new NativeURL(loc);
        routePath = pu.pathname;
        
        parentNavq = navqToken(pu.search);
      } catch {
        
      }
      applyReemit(win, routePath, parentNavq);
      
      applySenderShim(win);
      
      if (site) {
        const CP = "zl:" + site + ":";
        const cst = applyStorage(win, CP);
        applyIsolation(win, CP, cst);
        applyCookie(site, (doc as unknown) as Document);
      }
    } catch {
      /* a realm that refuses hooks stays native */
    }
  };
  
  const nav = w.navigation as
    | { addEventListener(t: string, fn: (e: unknown) => void): void }
    | undefined;
  if (nav && typeof nav.addEventListener === "function") {
    safe(() =>
      nav.addEventListener("navigate", (e) => {
        const ev = e as {
          cancelable?: boolean;
          defaultPrevented?: boolean;
          destination?: { url?: string; sameDocument?: boolean };
          formData?: FormData | null;
          preventDefault(): void;
        };
        if (!ev.cancelable || ev.destination?.sameDocument) return;
        
        if (ev.defaultPrevented) return;
        const dest = destAbs(String(ev.destination?.url ?? ""));
        if (dest === null) return;
        ev.preventDefault();
        
        mintRoute(dest, true).then((route) => {
          const target = route ?? navEncode(dest);
          if (!ev.formData) {
            (w.location as { href: string }).href = target;
            return;
          }
          const f = (w.document as Document).createElement("form") as HTMLFormElement;
          f.method = "POST";
          
          if (FORM_SET) FORM_SET.call(f, "action", target);
          else f.action = target;
          f.style.display = "none";
          
          for (const [k, v] of (ev.formData as FormData).entries()) {
            const i = (w.document as Document).createElement("input") as HTMLInputElement;
            i.type = "hidden";
            i.name = k;
            i.value = typeof v === "string" ? v : v.name;
            f.appendChild(i);
          }
          (w.document as Document).body.appendChild(f);
          f.submit();
          f.remove();
        });
      }),
    );
  }
  
  const F = w.HTMLFormElement as AnyRecord;
  if (F) {
    for (const m of ["submit", "requestSubmit"]) {
      const O = F.prototype[m];
      if (typeof O !== "function") continue;
      safe(() => {
        F.prototype[m] = function (this: AnyRecord) {
          const a = String(this.action);
          const r = rewire(a);
          if (r !== a) this.setAttribute("action", r);
          return O.apply(this, arguments);
        };
      });
    }
  }
  
  const D = w.document as Document | undefined;
  if (D) safe(() => Object.defineProperty(D, "referrer", {
    configurable: true,
    get: () => {
      try {
        if (w.parent !== w) {
          const pvo = (w.parent as unknown as AnyRecord).__zlVO;
          if (typeof pvo === "string" && pvo) return pvo + "/";
        }
      } catch { /* cross-realm parent: fall through to empty */ }
      return "";
    },
  }));
  
  const MO = w.MutationObserver as
    | (new (cb: (muts: Array<{ type: string; addedNodes: ArrayLike<AnyRecord> }>) => void) => {
        observe(t: AnyRecord, o: AnyRecord): void;
      })
    | undefined;
  if (D && MO && D.documentElement) {
    const rewired = (el: AnyRecord): void => {
      const tag = String(el.tagName ?? "").toUpperCase();
      if (tag !== "IFRAME" && tag !== "FRAME") return;
      const attr = (n: string, xf: (s: string) => string): void => {
        const s = typeof el.getAttribute === "function" ? el.getAttribute(n) : null;
        if (typeof s !== "string" || !s) return;
        const r = xf(s);
        if (r !== s && typeof el.setAttribute === "function") el.setAttribute(n, r);
      };
      
      {
        const s0 = typeof el.getAttribute === "function" ? el.getAttribute("src") : null;
        if (typeof s0 === "string" && s0 && typeof el.setAttribute === "function") {
          const d = destAbs(s0);
          if (d !== null) {
            el.setAttribute("src", "");
            mintRoute(d, true).then((route) => {
              try {
                if (el.getAttribute("src") === "") el.setAttribute("src", route ?? navEncode(d));
              } catch {
                /* the frame left the DOM */
              }
            });
          }
        }
      }
      
      if (tag === "IFRAME") attr("srcdoc", rewireSrcdoc);
      
      guardChild(el);
    };
    const scan = (n: AnyRecord): void => {
      if (!n || n.nodeType !== 1) return;
      rewired(n);
      if (typeof n.querySelectorAll === "function") {
        const frames = n.querySelectorAll("iframe,frame") as ArrayLike<AnyRecord>;
        for (let i = 0; i < frames.length; i++) rewired(frames[i]);
      }
    };
    let obs: { observe(t: AnyRecord, o: AnyRecord): void } | null = null;
    safe(() => {
      obs = new MO((muts) => {
        for (const m of muts) {
          if (m.type !== "childList") continue;
          for (let i = 0; i < m.addedNodes.length; i++) scan(m.addedNodes[i]);
        }
      });
      obs.observe(D.documentElement as unknown as AnyRecord, { childList: true, subtree: true });
    });
    
    const ES = w.Element as AnyRecord | undefined;
    const OAS = ES && ES.prototype && ES.prototype.attachShadow;
    if (typeof OAS === "function" && !(OAS as AnyRecord).__zlShadow) {
      safe(() => {
        (ES as AnyRecord).prototype.attachShadow = function (this: AnyRecord, init: AnyRecord) {
          const root = OAS.call(this, init);
          if (root) obs?.observe(root, { childList: true, subtree: true });
          return root;
        };
        ((ES as AnyRecord).prototype.attachShadow as AnyRecord).__zlShadow = true;
      });
    }
    
    if (typeof D.querySelectorAll === "function") {
      const frames = D.querySelectorAll("iframe,frame") as ArrayLike<AnyRecord>;
      for (let i = 0; i < frames.length; i++) guardChild(frames[i]);
    }
    
    if (typeof D.querySelectorAll === "function") {
      let elsLeft = SWEEP_MAX_ELEMENTS;
      let rootsLeft = SWEEP_MAX_ROOTS;
      const seen = new Set<AnyRecord>();
      const sweepRoot = (root: AnyRecord): void => {
        if (typeof root.querySelectorAll !== "function") return;
        const frames = root.querySelectorAll("iframe,frame") as ArrayLike<AnyRecord>;
        for (let i = 0; i < frames.length; i++) rewired(frames[i]);
        const all = root.querySelectorAll("*") as ArrayLike<AnyRecord>;
        for (let i = 0; i < all.length; i++) {
          if (elsLeft <= 0 || rootsLeft <= 0) return;
          elsLeft--;
          const inner = all[i].shadowRoot;
          if (!inner || typeof inner !== "object" || seen.has(inner)) continue;
          seen.add(inner);
          rootsLeft--;
          safe(() => obs?.observe(inner, { childList: true, subtree: true }));
          sweepRoot(inner);
        }
      };
      try {
        const all = D.querySelectorAll("*") as ArrayLike<AnyRecord>;
        for (let i = 0; i < all.length; i++) {
          if (elsLeft <= 0 || rootsLeft <= 0) break;
          elsLeft--;
          const root = all[i].shadowRoot;
          if (!root || typeof root !== "object" || seen.has(root)) continue;
          seen.add(root);
          rootsLeft--;
          safe(() => obs?.observe(root, { childList: true, subtree: true }));
          sweepRoot(root);
        }
      } catch {
        /* a hostile querySelectorAll never breaks the guard */
      }
    }
  }
  
  
  safe(() => armRwRealm(w as unknown as AnyRecord, engineOrigin));
  delete w.RTCPeerConnection;
  delete w.webkitRTCPeerConnection;
}
