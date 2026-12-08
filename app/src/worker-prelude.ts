

import { decodePath, encodeDest, setScheme } from "./codec";
import { siteToken } from "./pageload";
import { validateWsClose } from "./ws-close";
import { wsPayload } from "./ws-payload";


export function routeWorkerUrl(
  prefix: string,
  workerUrl: string,
  engineOrigin: string,
  arg: string,
): string {
  let abs: URL;
  try {
    abs = new URL(arg, workerUrl);
  } catch {
    return arg;
  }
  if (abs.origin === engineOrigin) return arg;
  if (abs.protocol !== "http:" && abs.protocol !== "https:") return arg;
  
  setScheme(prefix);
  const r = encodeDest(abs.href);
  
  return engineOrigin && r.startsWith("/") ? engineOrigin + r : r;
}



const mintMemo = new Map<string, Promise<string | null>>();

const MINT_MEMO_CAP = 256;


export function mintUrlViaRelay(
  post: ((m: unknown, t?: Transferable[]) => boolean | void) | null,
  dest: string,
  timeout = 5000,
): Promise<string | null> {
  if (!post) return Promise.resolve(null);
  const hit = mintMemo.get(dest);
  if (hit) {
    // LRU by recency: re-insert so eviction order tracks usage.
    mintMemo.delete(dest);
    mintMemo.set(dest, hit);
    return hit;
  }
  const p = new Promise<string | null>((resolve) => {
    const ch = new MessageChannel();
    let done = false;
    const fin = (route: string | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      ch.port1.onmessage = null;
      ch.port1.close();
      ch.port2.close();
      resolve(route);
    };
    const timer = setTimeout(() => fin(null), timeout);
    ch.port1.onmessage = (ev) => {
      const m = ev.data as { ok?: boolean; route?: unknown };
      fin(typeof m?.route === "string" ? m.route : null);
    };
    let delivered = false;
    try {
      delivered = post({ zl: "mint", msg: { type: "zl:mint", dest } }, [ch.port2]) !== false;
    } catch {
      delivered = false;
    }
    if (!delivered) fin(null);
  });
  if (mintMemo.size >= MINT_MEMO_CAP) {
    const oldest = mintMemo.keys().next();
    if (!oldest.done) mintMemo.delete(oldest.value);
  }
  mintMemo.set(dest, p);
  p.then((route) => {
    
    if (!route && mintMemo.get(dest) === p) mintMemo.delete(dest);
  });
  return p;
}



const G = globalThis as unknown as {
  importScripts?: (...args: string[]) => void;
  fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  __ZL_PREFIX__?: string;
  __ZL_SITE__?: string;
  __zlPreludeInit?: (route: string) => void;
  WebSocket?: new (u: string, p?: string | string[]) => WebSocket;
  postMessage?: (m: unknown, t?: Transferable[]) => void;
  location?: { href: string; origin: string };
  addEventListener?: (t: string, l: (ev: MessageEvent) => void) => void;
  onconnect?: unknown;
  Worker?: new (u: string, o?: WorkerOptions) => Worker;
  XMLHttpRequest?: new () => XMLHttpRequest;
  URL?: { createObjectURL: (b: unknown) => string; revokeObjectURL: (u: string) => void };
  Blob?: new (p: unknown[], o?: { type: string }) => unknown;
  __ZL_WORKER_BASE__?: string;
};

let installed = false;


export function installWorkerPrelude(route: string): void {
  const prefix = G.__ZL_PREFIX__;
  if (!prefix || installed) return; /* not a prelude context, or already wired */
  installed = true;
  setScheme(prefix);
  
  const base = typeof G.__ZL_WORKER_BASE__ === "string" ? G.__ZL_WORKER_BASE__ : "";
  const workerUrl = base || (decodePath(route) ?? G.location?.href ?? "");
  const engineOrigin = G.location?.origin ?? "";

  
  const site = G.__ZL_SITE__ ?? siteToken(workerUrl);
  applyWorkerStorage(globalThis, "zl:" + site + ":");

  if (typeof G.importScripts === "function") {
    const IS = G.importScripts.bind(globalThis);
    (globalThis as { importScripts?: unknown }).importScripts = (...args: string[]) =>
      IS(...args.map((a) => routeWorkerUrl(prefix, workerUrl, engineOrigin, a)));
  }
  
  if (typeof G.Worker === "function" && typeof G.XMLHttpRequest === "function") {
    const OW = G.Worker;
    const XHR = G.XMLHttpRequest;
    const readBlob = (u: string): string | null => {
      try {
        const x = new XHR();
        x.open("GET", u, false);
        x.send(null);
        return x.status === 200 && typeof x.responseText === "string" ? x.responseText : null;
      } catch {
        return null;
      }
    };
    const NW = function (u: string, o?: WorkerOptions): Worker {
      if (typeof u === "string" && u.startsWith("blob:")) {
        const text = readBlob(u);
        if (text !== null) {
          try {
            const mod = !!(o && o.type === "module");
            const bw = engineOrigin + "/zl-bw/?c=" + encodeURIComponent(JSON.stringify({ s: site, b: workerUrl }));
            
            
            const pt = readBlob(bw);
            const src =
              pt !== null && pt.indexOf("__zlPreludeInit") >= 0
                ? mod
                  ? pt + "\n" + text + "\n;try{URL.revokeObjectURL(self.location.href)}catch{}"
                  : pt + "\n" + text
                : mod
                  ? "import " + JSON.stringify(bw) + ";\n" + text +
                    "\n;try{URL.revokeObjectURL(self.location.href)}catch{}"
                  : "importScripts(" + JSON.stringify(bw) + ");\n" + text;
            const wu = G.URL!.createObjectURL(new G.Blob!([src], { type: "text/javascript" }));
            const wk = new OW(wu, o);
            if (!mod) try { G.URL!.revokeObjectURL(wu); } catch { /* best effort */ }
            return wk;
          } catch { /* fall through to native */ }
        }
      }
      return new OW(u, o);
    } as unknown as new (u: string, o?: WorkerOptions) => Worker;
    Object.defineProperty(NW, "name", { value: "Worker", configurable: true });
    try { G.Worker = NW; } catch { /* read-only: nested workers stay native */ }
  }

  
  if (typeof G.addEventListener === "function" && typeof G.postMessage === "function") {
    G.addEventListener("message", (ev: MessageEvent) => {
      const d = ev.data as { zl?: unknown } | null;
      if (d && typeof d === "object" && (d.zl === "ws" || d.zl === "mint")) {
        try { G.postMessage!(d, (ev.ports ?? []) as MessagePort[]); } catch { /* dropped */ }
      }
    });
  }

  
  const sharedPorts: unknown[] = [];
  const SHARED =
    typeof G.postMessage !== "function" &&
    typeof G.onconnect !== "undefined";
  if (SHARED && typeof G.addEventListener === "function") {
    G.addEventListener("connect", (ev) => {
      const p = ev.ports?.[0];
      if (p) sharedPorts.push(p);
    });
  }

  
  if (typeof G.fetch === "function") {
    const OF = G.fetch.bind(globalThis);
    
    const post: ((m: unknown, t?: Transferable[]) => boolean | void) | null =
      typeof G.postMessage === "function"
        ? (m, t) => {
            G.postMessage!(m, t);
            return true;
          }
        : (m, t) => {
            const p = pickRelayPort(sharedPorts as MessagePort[]);
            if (!p) return false;
            p.postMessage(m, t ?? []);
            return true;
          };
    (globalThis as { fetch?: unknown }).fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : null;
      if (url === null) return OF(input, init);
      let abs: URL;
      try {
        abs = new URL(url, workerUrl);
      } catch {
        return OF(input, init);
      }
      if (abs.origin === engineOrigin) return OF(input, init);
      if (abs.protocol !== "http:" && abs.protocol !== "https:") return OF(input, init);
      
      const absRoute = (r: string | null): string | null =>
        r && r.startsWith("/") ? engineOrigin + r : r;
      return mintUrlViaRelay(post, abs.href).then((route) => {
        const headers = new Headers(init?.headers);
        headers.set("x-zl-i", "worker");
        return OF(
          absRoute(route) ?? routeWorkerUrl(prefix, workerUrl, engineOrigin, url),
          { ...init, headers },
        );
      });
    };
  }

  
  if ((typeof G.postMessage === "function" || SHARED) && typeof G.WebSocket === "function") {
    const OWS = G.WebSocket;
    const LJWS = function (url: string, protocols?: string | string[]) {
      let u: URL;
      try {
        u = new URL(url);
      } catch {
        throw new DOMException(String(url), "SyntaxError");
      }
      if (u.protocol !== "ws:" && u.protocol !== "wss:") {
        return protocols === undefined ? new OWS(url) : new OWS(url, protocols);
      }
      const es = new EventTarget() as unknown as WebSocket;
      
      Object.setPrototypeOf(es, OWS.prototype);
      for (const h of ["onopen", "onmessage", "onerror", "onclose"])
        Object.defineProperty(es, h, {
          writable: true,
          enumerable: true,
          configurable: true,
          value: null,
        });
      let wsState = 0;
      let binType: "blob" | "arraybuffer" = "blob";
      let proto = "";
      let bufferedBytes = 0;
      const ch = new MessageChannel();
      let q = Promise.resolve();
      
      const fire = (e: Event) => {
        es.dispatchEvent(e);
        fireHandler(es, e);
      };
      const disp = (e: Event) => {
        q = q.then(() => void fire(e));
      };
      const fail = () => {
        wsState = 3;
        disp(new Event("error"));
        disp(new CloseEvent("close", { code: 1006, wasClean: false }));
      };
      ch.port1.onmessage = (ev) => {
        const m = ev.data as {
          ev?: string;
          data?: unknown;
          code?: number;
          clean?: boolean;
          protocol?: string;
          bytes?: number;
        };
        
        if (m?.ev === "open") {
          if (wsState >= 2) return;
          wsState = 1;
          proto = m.protocol ?? "";
          disp(new Event("open"));
        } else if (m?.ev === "message") {
          if (wsState >= 2) return;
          q = q.then(async () => {
            let data: unknown = m.data;
            if (binType === "arraybuffer" && data instanceof Blob) {
              data = await data.arrayBuffer();
            }
            fire(new MessageEvent("message", { data, origin: u.origin }));
          });
        } else if (m?.ev === "drain") {
          if (typeof m.bytes === "number" && Number.isFinite(m.bytes) && m.bytes >= 0)
            bufferedBytes = Math.max(0, bufferedBytes - Math.floor(m.bytes));
        } else if (m?.ev === "error") {
          disp(new Event("error"));
          
          if (m.code) {
            wsState = 3;
            disp(new CloseEvent("close", { code: m.code, wasClean: m.clean !== false }));
          }
        } else if (m?.ev === "close") {
          wsState = 3;
          disp(new CloseEvent("close", { code: m.code ?? 1005, wasClean: m.clean !== false }));
        }
      };
      const wsMsg = {
        zl: "ws",
        msg: {
          type: "zl:wsOpen",
          url,
          protocols: protocols === undefined ? [] : Array.isArray(protocols) ? protocols : [protocols],
        },
      };
      if (typeof G.postMessage === "function") {
        G.postMessage(wsMsg, [ch.port2]);
      } else {
        const relay = pickRelayPort(sharedPorts as MessagePort[]);
        if (!relay) {
          fail();
        } else {
          relay.postMessage(wsMsg, [ch.port2]);
        }
      }

      Object.defineProperties(es, {
        readyState: { get: () => wsState },
        url: { value: u.href },
        protocol: { get: () => proto },
        binaryType: {
          get: () => binType,
          set: (v: string) => {
            if (v === "blob" || v === "arraybuffer") binType = v;
          },
        },
        
        bufferedAmount: { get: () => bufferedBytes },
        extensions: { value: "" },
        close: {
          value: (code?: number, reason?: string) => {
            const normalized = validateWsClose(code, reason);
            if (wsState >= 2) return;
            wsState = 2;
            ch.port1.postMessage({ op: "close", code: normalized.code ?? 1000, reason: normalized.reason });
          },
        },
        send: {
          value: (data: unknown) => {
            const payload = wsPayload(data);
            if (wsState === 0) throw new DOMException("invalid state", "InvalidStateError");
            if (wsState >= 2) { bufferedBytes += payload.bytes; return; }
            ch.port1.postMessage({ op: "send", data: payload.data });
            bufferedBytes += payload.bytes;
          },
        },
      });
      return es;
    } as unknown as new (u: string, p?: string | string[]) => WebSocket;
    (LJWS as unknown as { CONNECTING: number }).CONNECTING = 0;
    (LJWS as unknown as { OPEN: number }).OPEN = 1;
    (LJWS as unknown as { CLOSING: number }).CLOSING = 2;
    (LJWS as unknown as { CLOSED: number }).CLOSED = 3;
    (LJWS as unknown as { prototype: object }).prototype = OWS.prototype;
    (globalThis as { WebSocket?: unknown }).WebSocket = LJWS;
  }
}


export function pickRelayPort<T>(ports: T[]): T | null {
  return ports.length ? ports[ports.length - 1] : null;
}


export function fireHandler(t: object, e: Event): void {
  const h = (t as Record<string, unknown>)["on" + e.type] as
    | ((ev: Event) => unknown)
    | undefined;
  try {
    if (h) h.call(t, e);
  } catch { /* contained, like a native listener */ }
}


export function applyWorkerStorage(t: Record<string, unknown>, P: string): void {
  const pre = (n: string) => P + n;
  {
    const IDB = t.indexedDB as IDBFactory | undefined;
    if (IDB) {
      const OPEN = IDB.open.bind(IDB);
      const DEL = IDB.deleteDatabase.bind(IDB);
      const shim: Record<string, unknown> = {
        open: (n: string, v?: number) => OPEN(pre(n), v),
        deleteDatabase: (n: string) => DEL(pre(n)),
      };
      const DBS = (IDB as unknown as {
        databases?: () => Promise<Array<{ name?: string; version?: number }>>;
      }).databases;
      if (typeof DBS === "function") {
        const call = DBS.bind(IDB);
        shim.databases = async () =>
          (await call())
            .filter((d) => typeof d.name === "string" && d.name.startsWith(P))
            .map((d) => ({ name: (d.name as string).slice(P.length), version: d.version }));
      }
      if (typeof IDB.cmp === "function") {
        const CMP = IDB.cmp.bind(IDB);
        shim.cmp = (a: string, b: string) => CMP(pre(a), pre(b));
      }
      try {
        Object.defineProperty(t, "indexedDB", { value: shim, configurable: true });
      } catch { /* read-only: stays unscoped */ }
    }
  }
  {
    const CA = t.caches as CacheStorage | undefined;
    if (CA) {
      const OPEN = CA.open.bind(CA);
      const DEL = CA.delete.bind(CA);
      const HAS = CA.has.bind(CA);
      const KEYS = CA.keys.bind(CA);
      const own = (n: string) => n.startsWith(P);
      const shim: Record<string, unknown> = {
        open: (n: string) => OPEN(pre(n)),
        delete: (n: string) => DEL(pre(n)),
        has: (n: string) => HAS(pre(n)),
        keys: () => KEYS().then((ks) => ks.filter(own).map((n) => n.slice(P.length))),
        match: async (rq: Request | string, o?: CacheQueryOptions) => {
          for (const n of await KEYS()) {
            if (!own(n)) continue;
            const hit = await (await CA.open(n)).match(rq, o);
            if (hit) return hit;
          }
          return undefined;
        },
      };
      try {
        Object.defineProperty(t, "caches", { value: shim, configurable: true });
      } catch { /* read-only: stays unscoped */ }
    }
  }
  {
    const BC = t.BroadcastChannel as (new (name: string) => BroadcastChannel) | undefined;
    if (typeof BC === "function") {
      const BCtor: new (name: string) => BroadcastChannel = BC;
      const ScopedChannel = function (this: unknown, name: string): BroadcastChannel & { name: string } {
        const real = new BCtor(P + name);
        return {
          name,
          get onmessage() {
            return real.onmessage;
          },
          set onmessage(fn) {
            real.onmessage = fn;
          },
          get onmessageerror() {
            return real.onmessageerror;
          },
          set onmessageerror(fn) {
            real.onmessageerror = fn;
          },
          postMessage: (m: unknown) => real.postMessage(m),
          close: () => real.close(),
          addEventListener: (ev: string, l: unknown, o?: unknown) =>
            real.addEventListener(ev, l as EventListener, o as boolean | AddEventListenerOptions),
          removeEventListener: (ev: string, l: unknown, o?: unknown) =>
            real.removeEventListener(ev, l as EventListener, o as boolean | EventListenerOptions),
          dispatchEvent: (ev: Event) => real.dispatchEvent(ev),
        };
      };
      try {
        Object.defineProperty(t, "BroadcastChannel", { value: ScopedChannel, configurable: true });
      } catch { /* read-only: stays unscoped */ }
    }
  }
}


G.__zlPreludeInit = installWorkerPrelude;
