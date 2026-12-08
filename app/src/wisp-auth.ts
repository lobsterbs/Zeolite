

import { normalizeWispUrl } from "./config";
import { DIAG } from "./diag";

export type WispAuthOutcome = "auth-required" | "invalid-credential" | "auth-unsupported";

export interface WispAuthStatus {
  mode: "none" | "password";
  /** Matching endpoint (origin + pathname), never the secret. */
  endpoint: string | null;
  
  secure: boolean;
  
  lastOutcome: WispAuthOutcome | null;
}

const EXT_PASSWORD_AUTH = 0x02;
const PKT_CONNECT = 0x01;
const PKT_DATA = 0x02;
const PKT_INFO = 0x05;
const PKT_CONTINUE = 0x03;
const PKT_CLOSE = 0x04;
const CLOSE_AUTH_BAD_CREDENTIALS = 0xc0;
const CLOSE_AUTH_BAD_SIGNATURE = 0xc1;
const CLOSE_AUTH_REQUIRED = 0xc2;
/** No v2 INFO/CONTINUE within this window: fail closed. */
const HANDSHAKE_TIMEOUT_MS = 10000;


export const WISP_GRANT_PACKETS = 0x10000;

const enc = new TextEncoder();

let cred: { endpoint: string; user: string; password: string; secure: boolean } | null = null;
let lastOutcome: WispAuthOutcome | null = null;

function outcome(o: WispAuthOutcome): void {
  if (lastOutcome === o) return;
  lastOutcome = o;
  DIAG.emit({
    category: "TRANSPORT",
    severity: "warning",
    message: "wisp auth: " + o,
  });
}


function endpointKey(url: string): string | null {
  try {
    const u = new URL(url);
    return u.origin + u.pathname;
  } catch {
    return null;
  }
}

function isLoopback(url: string): boolean {
  try {
    const h = new URL(url).hostname;
    return h === "localhost" || h === "127.0.0.1" || h === "[::1]";
  } catch {
    return false;
  }
}


export function configureWispAuth(
  endpoint: string,
  user: string,
  password: string,
): { ok: boolean; error?: string } {
  const norm = normalizeWispUrl(endpoint);
  if (!norm) return { ok: false, error: "wisp auth endpoint must be a parseable ws:// or wss:// URL" };
  const secure = norm.startsWith("wss://");
  if (!secure && !isLoopback(norm)) {
    return { ok: false, error: "wisp auth refuses credentials over ws:// outside loopback (wss:// required)" };
  }
  const u = enc.encode(user);
  const p = enc.encode(password);
  if (u.length === 0) return { ok: false, error: "wisp auth username is empty" };
  if (u.length > 255) return { ok: false, error: "wisp auth username exceeds 255 bytes" };
  if (p.length === 0) return { ok: false, error: "wisp auth password is empty" };
  if (p.length > 1024) return { ok: false, error: "wisp auth password exceeds 1024 bytes" };
  const key = endpointKey(norm);
  if (!key) return { ok: false, error: "wisp auth endpoint does not parse" };
  cred = { endpoint: key, user, password, secure };
  lastOutcome = null;
  return { ok: true };
}


export function clearWispAuth(): void {
  cred = null;
}


export function wispAuthStatus(): WispAuthStatus {
  return {
    mode: cred ? "password" : "none",
    endpoint: cred?.endpoint ?? null,
    secure: cred?.secure ?? true,
    lastOutcome,
  };
}


export function passwordAuthPayload(user: string, password: string): Uint8Array | null {
  const u = enc.encode(user);
  const p = enc.encode(password);
  if (u.length === 0 || u.length > 255 || p.length === 0 || p.length > 1024) return null;
  const out = new Uint8Array(1 + u.length + p.length);
  out[0] = u.length;
  out.set(u, 1);
  out.set(p, 1 + u.length);
  return out;
}


export function clientInfoWithAuth(user: string, password: string): Uint8Array | null {
  const auth = passwordAuthPayload(user, password);
  if (!auth) return null;
  const out = new Uint8Array(12 + auth.length);
  out[0] = PKT_INFO;
  const dv = new DataView(out.buffer);
  out[5] = 2;
  out[6] = 1;
  out[7] = EXT_PASSWORD_AUTH;
  dv.setUint32(8, auth.length, true);
  out.set(auth, 12);
  return out;
}

const MAX_EXTS = 64;
const MAX_EXT_META = 4096;

function u32le(b: Uint8Array, p: number): number {
  return b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24);
}


export function appendPasswordAuth(
  frame: Uint8Array,
  user: string,
  password: string,
): Uint8Array | null {
  if (frame.length < 7 || frame[0] !== PKT_INFO) return null;
  if (u32le(frame, 1) !== 0) return null;
  const exts: Array<[number, Uint8Array]> = [];
  let pos = 7;
  while (pos < frame.length) {
    if (pos + 5 > frame.length || exts.length >= MAX_EXTS) return null;
    const id = frame[pos];
    const len = u32le(frame, pos + 1);
    if (len < 0 || len > MAX_EXT_META || pos + 5 + len > frame.length) return null;
    exts.push([id, frame.slice(pos + 5, pos + 5 + len)]);
    pos += 5 + len;
  }
  const auth = passwordAuthPayload(user, password);
  if (!auth) return null;
  const total = 7 + exts.reduce((n, [, m]) => n + 5 + m.length, 0) + 5 + auth.length;
  const out = new Uint8Array(total);
  out.set(frame.slice(0, 7), 0);
  const dv = new DataView(out.buffer);
  let w = 7;
  for (const [id, meta] of exts) {
    out[w] = id;
    dv.setUint32(w + 1, meta.length, true);
    out.set(meta, w + 5);
    w += 5 + meta.length;
  }
  out[w] = EXT_PASSWORD_AUTH;
  dv.setUint32(w + 1, auth.length, true);
  out.set(auth, w + 5);
  return out;
}


export function upgradeConnectFrame(frame: Uint8Array): Uint8Array | null {
  if (frame.length < 8 || frame[0] !== PKT_CONNECT) return null;
  const hostLen = frame.length - 8;
  if (hostLen > 255) return null;
  const out = new Uint8Array(frame.length + 1);
  out.set(frame.slice(0, 8), 0);
  out[8] = hostLen;
  out.set(frame.slice(8), 9);
  return out;
}


export function closeAuthOutcome(frame: Uint8Array): WispAuthOutcome | null {
  if (frame.length < 6 || frame[0] !== PKT_CLOSE) return null;
  if (u32le(frame, 1) !== 0) return null;
  switch (frame[5]) {
    case CLOSE_AUTH_BAD_CREDENTIALS:
      return "invalid-credential";
    case CLOSE_AUTH_REQUIRED:
      return "auth-required";
    case CLOSE_AUTH_BAD_SIGNATURE:
      return "auth-unsupported";
    default:
      return null;
  }
}

const AUTH_FLAG = "__zlWispAuth";

interface AuthGlobal {
  WebSocket?: typeof WebSocket;
  location?: { href: string };
}

function toBytes(d: unknown): Uint8Array | null {
  if (d instanceof ArrayBuffer) return new Uint8Array(d);
  if (ArrayBuffer.isView(d)) {
    const v = d as ArrayBufferView;
    return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  }
  return null;
}

type HsState = "wait-info" | "wait-continue" | "done";


export function installWispAuthSocket(g: AuthGlobal = globalThis as AuthGlobal): void {
  const Orig = g.WebSocket;
  if (!Orig || (Orig as unknown as Record<string, unknown>)[AUTH_FLAG]) return;

  class ZlWispAuthWebSocket extends Orig {
    private armed = false;
    private nativeV2 = false;
    private hs: HsState = "wait-info";
    private rewrote = false;
    private held: Uint8Array[] = [];
    
    /* #829: single guard: only the synchronous message handler mutates this map. */
    private credits = new Map<number, number>();
    private timer: ReturnType<typeof setTimeout> | null = null;
    constructor(url: string | URL, protocols?: string | string[]) {
      const c = cred;
      const key = endpointKey(String(url));
      const matched = c !== null && key === c.endpoint;
      let protos: string | string[] | undefined = protocols;
      let native = false;
      if (matched) {
        const list: string[] =
          protocols === undefined ? [] : Array.isArray(protocols) ? [...protocols] : [protocols];
        native = list.some((p) => p.toLowerCase() === "wisp");
        if (!native) protos = [...list, "wisp"];
      }
      super(url, protos);
      this.armed = matched;
      if (!matched) return;
      this.nativeV2 = native;
      this.timer = setTimeout(() => {
        if (this.hs !== "done") this.failClosed("auth-unsupported");
      }, HANDSHAKE_TIMEOUT_MS);
      
      this.addEventListener("message", (ev: MessageEvent) => this.onAuthMessage(ev));
    }
    private onAuthMessage(ev: MessageEvent): void {
      const bytes = toBytes(ev.data);
      if (!bytes) return;
      const o = closeAuthOutcome(bytes);
      if (o) {
        
        outcome(o);
        if (this.hs !== "done") this.failClosed();
        return;
      }
      if (this.nativeV2 || this.hs === "done") {
        this.maybeGrant(bytes);
        return;
      }
      if (this.hs === "wait-info") {
        if (bytes[0] !== PKT_INFO || u32le(bytes, 1) !== 0) return;
        
        this.hs = "wait-continue";
        const c = cred;
        const info = c ? clientInfoWithAuth(c.user, c.password) : null;
        if (!info) {
          this.failClosed();
          return;
        }
        super.send(info);
        return;
      }
      
      if (bytes[0] === PKT_CONTINUE && u32le(bytes, 1) === 0) {
        const c = cred;
        this.hs = "done";
        if (this.timer !== null) clearTimeout(this.timer);
        this.timer = null;
        if (!c) {
          /* Credentials were cleared mid-flight: do not connect. */
          this.failClosed();
          return;
        }
        
        for (const f of this.held) {
          const up = f[0] === PKT_CONNECT ? upgradeConnectFrame(f) : f;
          if (!up) {
            this.failClosed("auth-unsupported");
            return;
          }
          super.send(up);
        }
        this.held = [];
      }
    }
    send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
      if (!this.armed) {
        super.send(data);
        return;
      }
      if (this.nativeV2) {
        /* v2-native vendor: rewrite only its first outgoing frame. */
        if (this.rewrote) {
          super.send(data);
          return;
        }
        this.rewrote = true;
        const c = cred;
        const bytes = toBytes(data);
        const rewritten = c && bytes ? appendPasswordAuth(bytes, c.user, c.password) : null;
        if (!rewritten) {
          
          this.failClosed("auth-unsupported");
          return;
        }
        super.send(rewritten);
        return;
      }
      
      const bytes = toBytes(data);
      if (!bytes) {
        this.failClosed("auth-unsupported");
        return;
      }
      if (this.hs !== "done") {
        this.held.push(bytes);
        return;
      }
      if (bytes[0] === PKT_CONNECT) {
        const up = upgradeConnectFrame(bytes);
        if (!up) {
          this.failClosed("auth-unsupported");
          return;
        }
        super.send(up);
        return;
      }
      super.send(data);
    }
    
    private maybeGrant(bytes: Uint8Array): void {
      if (!this.armed || this.nativeV2 || bytes.length < 5) return;
      const t = bytes[0];
      const id = u32le(bytes, 1);
      if (t === PKT_CLOSE) {
        this.credits.delete(id);
        return;
      }
      if (t !== PKT_CONTINUE && t !== PKT_DATA) return;
      if (id === 0) return;
      if (!this.credits.has(id)) {
        this.credits.set(id, 0);
        this.grant(id);
        return;
      }
      if (t === PKT_CONTINUE) return;
      const n = (this.credits.get(id) ?? 0) + 1;
      if (n >= WISP_GRANT_PACKETS / 2) {
        this.credits.set(id, 0);
        this.grant(id);
      } else {
        this.credits.set(id, n);
      }
    }
    private grant(id: number): void {
      const out = new Uint8Array(9);
      const dv = new DataView(out.buffer);
      out[0] = PKT_CONTINUE;
      dv.setUint32(1, id, true);
      dv.setUint32(5, WISP_GRANT_PACKETS, true);
      super.send(out);
    }
    private failClosed(o?: WispAuthOutcome): void {
      if (o) outcome(o);
      this.hs = "done";
      this.held = [];
      if (this.timer !== null) clearTimeout(this.timer);
      this.timer = null;
      try {
        this.close();
      } catch {
        /* already closing */
      }
    }
  }

  (ZlWispAuthWebSocket as unknown as Record<string, unknown>)[AUTH_FLAG] = true;
  g.WebSocket = ZlWispAuthWebSocket;
}
