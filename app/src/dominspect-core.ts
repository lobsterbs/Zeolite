


const REDACT_QS =
  /([?&#](?:code|state|nonce|code_verifier|id_token|access_token|refresh_token|session_token|credential|g-recaptcha-response|h-captcha-response|cf-turnstile-response)=)[^&#\s]*/gi;
const REDACT_AUTH = /((?:bearer|basic)\s+)[A-Za-z0-9._~+/=-]+/gi;
const REDACT_KV = /((?:token|password|secret|api[_-]?key)["'\s:=]+)([^&\s;]+)/gi;

function red(s: string): string {
  return s
    .slice(0, 500)
    .replace(REDACT_QS, "$1[redacted]")
    .replace(REDACT_AUTH, "$1[redacted]")
    .replace(REDACT_KV, "$1[redacted]");
}


function flatArg(v: unknown): string {
  const t = typeof v;
  if (t === "string") return red(v as string);
  if (t === "number" || t === "boolean" || t === "undefined") return String(v);
  if (t === "bigint" || t === "symbol" || t === "function") return "[" + t + "]";
  try {
    const n = (v as { constructor?: { name?: string } }).constructor?.name;
    return "[object " + (typeof n === "string" && n ? n : "Object") + "]";
  } catch {
    return "[object]";
  }
}

const RING_CAP = 128;
const MAX_DEPTH = 12;
const MAX_NODES = 500;
const STYLE_CAP = 64;
const STORAGE_KEYS_CAP = 128;
const STORAGE_KEY_LEN = 128;
const STORAGE_VALUE_LEN = 500;

const STORAGE_ENUM_CEILING = 4096;

const SENSITIVE_ATTRS: Record<string, boolean> = {
  value: true,
  checked: true,
  selected: true,
};

interface CtlMessage {
  type?: string;
  on?: boolean;
  op?: string;
  nodeId?: number;
  storage?: boolean;
}

interface StoreLike {
  length: number;
  key(i: number): string | null;
  getItem(k: string): string | null;
}

interface StorageView {
  entries: Array<{ k: string; v: string }>;
  truncated: boolean;
  unavailable: boolean;
}

export function applyDomInspect(w: Record<string, unknown>): void {
  const nav = w.navigator as
    | {
        serviceWorker?: {
          controller?: unknown;
          addEventListener: (t: string, f: (ev: MessageEvent) => void) => void;
        };
      }
    | undefined;
  const sw = nav && nav.serviceWorker;
  
  const ctl = (w as unknown as { __zlSwCtl?: unknown }).__zlSwCtl || (sw && sw.controller);
  if (!sw || !ctl) return;

  const gen = Date.now();
  let auth = false;
  let storageOk = false;
  let ring: Array<{ level: string; ts: number; args: string[] }> = [];
  let ringDropped = 0;
  
  let nodes: Array<Record<string, unknown>> = [];
  /* The one highlight overlay (data-zl-di-hl). Null when cleared. */
  let hl: Record<string, unknown> | null = null;

  const consoleObj = w.console as Record<string, unknown> | undefined;
  const originals: Record<string, unknown> = {};
  const LEVELS = ["error", "warn", "log", "info"];

  function capture(level: string, args: unknown[]): void {
    if (ring.length >= RING_CAP) {
      ring.shift();
      ringDropped++;
    }
    const out: string[] = [];
    for (let i = 0; i < args.length && i < 8; i++) out.push(flatArg(args[i]));
    ring.push({ level, ts: Date.now(), args: out });
  }

  function patch(on: boolean): void {
    if (!consoleObj) return;
    for (const level of LEVELS) {
      if (on && originals[level] === undefined) {
        originals[level] = consoleObj[level];
        consoleObj[level] = function (this: unknown, ...args: unknown[]) {
          try {
            capture(level, args);
          } catch {
            
          }
          return (originals[level] as (...a: unknown[]) => unknown).apply(this, args);
        };
      } else if (!on && originals[level] !== undefined) {
        consoleObj[level] = originals[level];
        delete originals[level];
      }
    }
  }

  
  function clearHighlight(): void {
    if (!hl) return;
    try {
      const parent = (hl as { parentNode?: { removeChild(c: unknown): void } }).parentNode;
      if (parent) parent.removeChild(hl);
      else (hl as { remove?(): void }).remove?.();
    } catch {
      /* the page removed it itself */
    }
    hl = null;
  }

  function setHighlight(el: Record<string, unknown>): boolean {
    const doc = w.document as
      | {
          documentElement?: Record<string, unknown> & { appendChild(c: unknown): unknown };
        }
      | undefined;
    const root = doc && doc.documentElement;
    if (!root) return false;
    let rect: { left?: number; top?: number; width?: number; height?: number };
    try {
      rect = (el as { getBoundingClientRect(): { left: number; top: number; width: number; height: number } })
        .getBoundingClientRect();
    } catch {
      return false;
    }
    if (hl) clearHighlight();
    const mk = w.document as unknown as { createElement?: (t: string) => Record<string, unknown> };
    if (typeof mk.createElement !== "function") return false;
    const div = mk.createElement("div") as Record<string, unknown> & {
      style: Record<string, string>;
      setAttribute: (n: string, v: string) => void;
    };
    div.setAttribute("data-zl-di-hl", "1");
    div.style.position = "fixed";
    div.style.left = Math.round(rect.left ?? 0) + "px";
    div.style.top = Math.round(rect.top ?? 0) + "px";
    div.style.width = Math.max(Math.round(rect.width ?? 0), 0) + "px";
    div.style.height = Math.max(Math.round(rect.height ?? 0), 0) + "px";
    div.style.outline = "2px solid #ff9800";
    div.style.boxShadow = "0 0 0 9999px rgba(255,152,0,0.12)";
    div.style.pointerEvents = "none";
    div.style.zIndex = "2147483647";
    try {
      root.appendChild(div);
    } catch {
      return false;
    }
    hl = div;
    return true;
  }

  
  function readStore(s: unknown): StorageView {
    if (!s || typeof (s as { length?: unknown }).length !== "number") {
      return { entries: [], truncated: false, unavailable: true };
    }
    const store = s as unknown as StoreLike;
    try {
      const len = store.length;
      
      const sweep = Math.min(len, STORAGE_ENUM_CEILING);
      const keys: string[] = [];
      for (let i = 0; i < sweep; i++) {
        const rk = String(store.key(i) ?? "");
        if (rk) keys.push(rk);
      }
      keys.sort();
      const entries: Array<{ k: string; v: string }> = [];
      for (const rk of keys.slice(0, STORAGE_KEYS_CAP)) {
        let v = "";
        try {
          v = String(store.getItem(rk) ?? "").slice(0, STORAGE_VALUE_LEN);
        } catch {
          v = "";
        }
        entries.push({ k: red(rk.slice(0, STORAGE_KEY_LEN)), v: red(v) });
      }
      return { entries, truncated: len > STORAGE_KEYS_CAP, unavailable: false };
    } catch {
      return { entries: [], truncated: false, unavailable: true };
    }
  }

  function serialize(root: Record<string, unknown>): {
    tree: Record<string, unknown>;
    truncated: boolean;
  } {
    let count = 0;
    let truncated = false;
    nodes = [];
    const walk = (n: Record<string, unknown>, depth: number): Record<string, unknown> => {
      if (count >= MAX_NODES) {
        truncated = true;
        return { truncated: true };
      }
      count++;
      nodes.push(n);
      const o: Record<string, unknown> = { i: nodes.length - 1, tag: n.tagName };
      const id = n.id;
      if (typeof id === "string" && id) o.id = red(id);
      const cls = n.className;
      if (typeof cls === "string" && cls) o.class = red(cls);
      const attrs: Record<string, string> = {};
      const list = n.attributes as Array<{ name: string; value: string }> | undefined;
      if (list) {
        for (let i = 0; i < list.length && i < 32; i++) {
          const name = String(list[i].name).toLowerCase();
          if (SENSITIVE_ATTRS[name]) continue;
          attrs[name] = red(String(list[i].value));
        }
      }
      if (Object.keys(attrs).length) o.attrs = attrs;
      if (depth >= MAX_DEPTH) {
        truncated = true;
        o.truncated = true;
        return o;
      }
      const kids = n.children as Array<Record<string, unknown>> | undefined;
      const out: Array<Record<string, unknown>> = [];
      if (kids) {
        for (let i = 0; i < kids.length; i++) {
          if (count >= MAX_NODES) {
            truncated = true;
            break;
          }
          out.push(walk(kids[i], depth + 1));
        }
      }
      o.children = out;
      return o;
    };
    return { tree: walk(root, 0), truncated };
  }

  function computedStyles(nodeId: number): Array<[string, string]> | null {
    const el = nodes[nodeId];
    if (!el) return null;
    const gcs = w.getComputedStyle as ((n: unknown) => {
      length: number;
      item: (i: number) => string;
      getPropertyValue: (n: string) => string;
    }) | undefined;
    if (!gcs) return null;
    let cs: { length: number; item: (i: number) => string; getPropertyValue: (n: string) => string };
    try {
      cs = gcs(el);
    } catch {
      return null;
    }
    const out: Array<[string, string]> = [];
    const n = Math.min(cs.length, STYLE_CAP);
    for (let i = 0; i < n; i++) {
      const name = cs.item(i);
      out.push([name, red(String(cs.getPropertyValue(name)).slice(0, 200))]);
    }
    return out;
  }

  
  function handle(ev: MessageEvent): void {
    if (ev.source !== ctl) return;
    const m = ev.data as CtlMessage | null;
    if (!m) return;
    if (m.type === "zl:domInspectCtl") {
      const port = ev.ports && ev.ports[0];
      if (m.on === true) {
        auth = true;
        storageOk = m.storage === true;
        patch(true);
        if (port) port.postMessage({ ok: true, gen });
      } else {
        
        auth = false;
        storageOk = false;
        clearHighlight();
        patch(false);
        ring = [];
        ringDropped = 0;
        nodes = [];
        if (port) port.postMessage({ ok: true, gen });
      }
      return;
    }
    if (m.type !== "zl:domInspectReq" || !auth) return;
    
    const port = ev.ports && ev.ports[0];
    if (!port) return;
    if (m.op === "snapshot") {
      const doc = w.document as { documentElement?: Record<string, unknown> } | undefined;
      const root = doc && doc.documentElement;
      if (!root) {
        port.postMessage({ ok: false, gen, error: "no document" });
        return;
      }
      const s = serialize(root);
      port.postMessage({ ok: true, gen, tree: s.tree, truncated: s.truncated, nodes: nodes.length });
      return;
    }
    if (m.op === "styles" && typeof m.nodeId === "number") {
      const styles = computedStyles(m.nodeId);
      port.postMessage(
        styles
          ? { ok: true, gen, styles, truncated: nodes.length >= MAX_NODES }
          : { ok: false, gen, error: "no such snapshot node" },
      );
      return;
    }
    if (m.op === "highlight") {
      if (m.nodeId === undefined || m.nodeId === null) {
        clearHighlight();
        port.postMessage({ ok: true, gen });
        return;
      }
      const el = typeof m.nodeId === "number" ? nodes[m.nodeId] : undefined;
      if (!el || !setHighlight(el)) {
        port.postMessage({ ok: false, gen, error: "no such snapshot node" });
        return;
      }
      port.postMessage({ ok: true, gen });
      return;
    }
    if (m.op === "storage") {
      if (!storageOk) {
        port.postMessage({ ok: false, gen, error: "storage view not granted" });
        return;
      }
      
      const local = readStore(w.localStorage);
      const session = readStore(w.sessionStorage);
      port.postMessage({ ok: true, gen, local, session });
      return;
    }
    if (m.op === "console") {
      port.postMessage({ ok: true, gen, entries: ring, dropped: ringDropped });
      return;
    }
    port.postMessage({ ok: false, gen, error: "bad op" });
  }

  w.__zlDomInspect = handle;
  sw.addEventListener("message", handle);
}
