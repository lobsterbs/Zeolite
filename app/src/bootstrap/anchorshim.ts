

import { controlQuery } from "./controlquery";

type AnyRecord = Record<string, any>;


export const NativeURL = URL;


const memo = new Map<string, string>();
const MEMO_MAX = 512;

const elMemo = new WeakMap<AnyRecord, { attr: string; dest: string }>();

const inflight = new Set<string>();
const BATCH_MAX = 64;
const SCAN_DEBOUNCE = 200;

const HARVEST_RE = /(?:https?:\/\/|\/zl\/)[^\s"'`<>{}\\]+/g;

const harvested = new WeakSet<AnyRecord>();


function routeShaped(v: string): boolean {
  try {
    const u = new NativeURL(v, "http://z/");
    return u.pathname.startsWith("/__zl_") || /[?&]zlNavh=[A-Za-z0-9_-]{12,}/.test(u.search) ||
      /^[A-Za-z0-9_-]{12,}$/.test(u.pathname.split("/")[2] ?? "");
  } catch { return false; }
}

function memoSet(k: string, v: string): void {
  memo.delete(k);
  memo.set(k, v);
  if (memo.size > MEMO_MAX) memo.delete(memo.keys().next().value!);
}


let realm: AnyRecord | null = null;

let nativeGetAttr: ((this: AnyRecord, n: string) => string | null) | null = null;
let scanTimer: ReturnType<typeof setTimeout> | null = null;
let scanning = false;

function scheduleScan(): void {
  if (scanTimer !== null || scanning || !realm) return;
  scanTimer = setTimeout(() => {
    scanTimer = null;
    scan();
  }, SCAN_DEBOUNCE);
}


function scan(): void {
  scanning = true;
  try {
    const w = realm;
    const doc = w && w.document;
    if (!doc || typeof doc.querySelectorAll !== "function") return;
    const batch = new Set<string>();
    const rows: Array<[AnyRecord, string, string]> = [];
    let more = false;
    for (const n of doc.querySelectorAll("a[href],area[href]") as Iterable<AnyRecord>) {
      const g = nativeGetAttr ?? n.getAttribute;
      let a: string;
      try { a = g.call(n, "href"); } catch { continue; }
      if (!a || elMemo.get(n)?.attr === a) continue;
      if (batch.size >= BATCH_MAX) { more = true; break; }
      let abs = a;
      try { abs = new NativeURL(a, w!.location.href).href; } catch { /* keep raw */ }
      for (const r of new Set([a, abs])) {
        if (!routeShaped(r)) continue;
        const hit = memo.get(r);
        if (hit !== undefined) elMemo.set(n, { attr: a, dest: hit });
        else if (!inflight.has(r)) { batch.add(r); rows.push([n, a, r]); }
      }
    }
    
    for (const n of doc.querySelectorAll("script:not([src])") as Iterable<AnyRecord>) {
      if (harvested.has(n)) continue;
      const t = typeof n.textContent === "string" ? n.textContent : "";
      if (!t) { harvested.add(n); continue; }
      let cut = false;
      for (const m of t.match(HARVEST_RE) ?? []) {
        if (!routeShaped(m) || memo.has(m) || inflight.has(m)) continue;
        if (batch.size >= BATCH_MAX) { more = true; cut = true; break; }
        batch.add(m);
      }
      if (cut) break;
      harvested.add(n);
    }
    if (batch.size) decodeBatch([...batch], more, (r, d) => {
      for (const [n, a, route] of rows) if (route === r) elMemo.set(n, { attr: a, dest: d ?? "" });
    });
  } finally { scanning = false; }
}


function decodeBatch(
  routes: string[],
  more: boolean,
  fill?: (route: string, dest: string | null) => void,
): void {
  const uniq: string[] = [];
  for (const r of routes) {
    if (memo.has(r) || inflight.has(r)) continue;
    inflight.add(r);
    uniq.push(r);
    if (uniq.length >= BATCH_MAX + 1) {
      break;
    }
  }
  if (!uniq.length) return;
  controlQuery({ type: "zl:decodeRoutes", routes: uniq }, data => {
    for (const r of uniq) inflight.delete(r);
    const d = (data ?? {}) as { ok?: boolean; dests?: unknown[] };
    if (!d.ok || !Array.isArray(d.dests)) return;
    for (let i = 0; i < uniq.length && i < d.dests.length; i++) {
      const dst = d.dests[i];
      memoSet(uniq[i], typeof dst === "string" ? dst : "");
      if (fill) fill(uniq[i], typeof dst === "string" ? dst : null);
    }
    
    if (more) scheduleScan();
  });

}


export function anchorVirtual(v: string): string | undefined {
  const hit = memo.get(v);
  if (hit !== undefined) return hit === "" ? undefined : hit;
  if (!routeShaped(v)) return undefined;
  if (!scanTimer && !scanning) decodeBatch([v], false);
  else scheduleScan();
  return undefined;
}


export function applyAnchorShim(w: Record<string, unknown>): void {
  realm = w as AnyRecord;
  const doc = (w as AnyRecord).document as AnyRecord | undefined;
  if (doc) {
    if (doc.readyState === "loading" && typeof (w as AnyRecord).addEventListener === "function") {
      try {
        (w as AnyRecord).addEventListener("DOMContentLoaded", scheduleScan, { once: true });
      } catch {
        
      }
    } else {
      scheduleScan();
    }
  }
  const MO = (w as AnyRecord).MutationObserver as
    | (new (cb: () => void) => { observe(t: AnyRecord, o: AnyRecord): void })
    | undefined;
  if (MO && doc && doc.documentElement) {
    try {
      new MO(scheduleScan).observe(doc.documentElement, {
        childList: true,
        subtree: true, attributes: true, attributeFilter: ["href"],
      });
    } catch {
      
    }
  }
  const ES = (w as AnyRecord).Element as AnyRecord | undefined;
  const proto = ES && ES.prototype;
  if (!proto) return;
  const O = proto.getAttribute;
  if (typeof O !== "function") return;
  nativeGetAttr = O;
  proto.getAttribute = function (this: AnyRecord, n: string) {
    const v = O.call(this, n);
    if (String(n).toLowerCase() === "href" && /^(a|area)$/i.test(this.tagName) && v !== null) {
      const e = elMemo.get(this);
      return (e && e.attr === v ? e.dest : memo.get(v)) || v;
    }
    return v;
  };
  
  for (const C of [(w as AnyRecord).HTMLAnchorElement, (w as AnyRecord).HTMLAreaElement]) {
    const hp = C && C.prototype;
    if (!hp) continue;
    for (const prop of "protocol host hostname port pathname search hash origin".split(" ")) {
      const d = Object.getOwnPropertyDescriptor(hp, prop);
      if (!d || !d.get) continue;
      Object.defineProperty(hp, prop, { ...d, get(this: AnyRecord) {
        try { return (new NativeURL(this.href) as unknown as AnyRecord)[prop]; }
        catch { return d.get!.call(this); }
      } });
    }
    if (Object.getOwnPropertyDescriptor(hp, "toString")?.value) hp.toString = function(this: AnyRecord) { return String(this.href); };
  }
  
  const SAE = (w as AnyRecord).SVGAElement as AnyRecord | undefined;
  if (SAE && SAE.prototype) {
    const sd = Object.getOwnPropertyDescriptor(SAE.prototype, "href");
    if (sd && typeof sd.get === "function") {
      const nativeSvgGet = sd.get as (this: AnyRecord) => AnyRecord;
      Object.defineProperty(SAE.prototype, "href", {
        configurable: true,
        enumerable: true,
        get(this: AnyRecord) {
          const raw = nativeSvgGet.call(this);
          const b = raw && typeof raw.baseVal === "string" ? raw.baseVal : "";
          const v = b ? anchorVirtual(b) : undefined;
          if (v === undefined) return raw;
          return {
            get baseVal() {
              return v;
            },
            set baseVal(x: string) {
              try {
                raw.baseVal = x;
              } catch {
                /* a refused write stays native */
              }
            },
            get animVal() {
              return v;
            },
          };
        },
      });
    }
  }
}


export function urlVirtual(v: string): string | undefined {
  const hit = memo.get(v);
  if (hit !== undefined) return hit === "" ? undefined : hit;
  if (!routeShaped(v)) return undefined;
  decodeBatch([v], false);
  return undefined;
}


export function applyUrlShim(w: Record<string, unknown>): void {
  const NU = (w as AnyRecord).URL as
    | (new (input: string | URL, base?: string | URL) => URL)
    | undefined;
  if (!NU || typeof NU !== "function") return;
  if ((NU as unknown as AnyRecord).__zlUrlWrap) return;
  const Wrapped = function (input: string | URL, base?: string | URL): URL {
    if (!new.target) throw new TypeError("Failed to construct 'URL': Please use the 'new' operator");
    const s = typeof input === "string" ? input : String(input ?? "");
    const d = urlVirtual(s);
    if (d !== undefined) return new NativeURL(d);
    return Reflect.construct(NU, [input, base]);
  } as AnyRecord;
  Wrapped.__zlUrlWrap = true;
  const rec = NU as unknown as AnyRecord;
  
  for (const k of Object.getOwnPropertyNames(rec)) {
    if (k === "prototype" || k === "length" || k === "name") continue;
    const fn = rec[k];
    if (typeof fn === "function") Wrapped[k] = fn;
  }
  if (typeof rec.canParse === "function") {
    Wrapped.canParse = (input: string | URL, base?: string | URL): boolean =>
      urlVirtual(String(input ?? "")) !== undefined || rec.canParse(input, base);
  }
  if (typeof rec.parse === "function") {
    Wrapped.parse = function (input: string | URL, base?: string | URL): URL | null {
      try {
        const s = typeof input === "string" ? input : String(input ?? "");
        const d = urlVirtual(s);
        if (d !== undefined) return new NativeURL(d);
        return Reflect.construct(NU, [input, base]);
      } catch {
        return null;
      }
    };
  }
  try { Wrapped.prototype = rec.prototype; } catch { /* a locked prototype keeps the wrapper's own */ }
  (w as AnyRecord).URL = Wrapped;
}
