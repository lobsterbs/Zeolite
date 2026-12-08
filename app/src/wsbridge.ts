

import { DIAG } from "./diag";

export interface WsHandle {
  send(data: unknown): void;
  close(code: number, reason?: string): void;
  
  ping?(): boolean;
  
  lastPongAt?(): number;
  
  drainAt?(): number | null;
}

export interface WsFactory {
  open(
    url: string,
    protocols: string[],
    h: {
      onopen(protocol: string): void;
      onmessage(data: unknown): void;
      
      onclose(code: number, reason: string, clean?: boolean): void;
      onerror(error: string): void;
    },
    
    headers?: Array<[string, string]>,
  ): WsHandle;
}

export interface WsHooks {
  /** Connection attempt started (factory accepted). Returns a token. */
  attempt(url: string, upgraded: boolean): unknown;
  /** Handshake done, connection usable. */
  onReady(token: unknown, protocol: string, ms: number): void;
  /** rx/tx byte accounting (one direction per call). */
  onBytes(token: unknown, rx: number, tx: number): void;
  /** Connection ended; clean marks a normal close handshake. */
  onClose(token: unknown, code: number, clean: boolean, ms: number): void;
  /** Tracing seam (no-op unless tracing is on). */
  trace(d: {
    subsystem: string;
    rule?: string;
    original: string;
    result: string;
    resource?: string;
  }): void;
}


export interface PortLike {
  postMessage(data: unknown): void;
  close(): void;
  onmessage: ((ev: { data: unknown }) => void) | null;
}

const ENC = new TextEncoder();

function byteSize(d: unknown): number {
  if (typeof d === "string") return ENC.encode(d).length;
  if (d instanceof Blob) return d.size;
  if (d instanceof ArrayBuffer) return d.byteLength;
  if (ArrayBuffer.isView(d)) return (d as ArrayBufferView).byteLength;
  return 0;
}

interface Conn {
  handle: WsHandle;
  token: unknown;
  url: string;
  ready: boolean;
  t0: number;
  
  pending: unknown[];
  
  ka?: ReturnType<typeof setInterval>;
  
  openDeadline?: ReturnType<typeof setTimeout>;
  missed: number;
  lastPong: number;
  
  drainAcked: number;
  
  traceId: string;
  errored: boolean;
}

export interface WsBridgeOptions {
  
  keepaliveIntervalMs?: number;
  /** Consecutive unanswered pings before an abnormal close. */
  keepaliveMisses?: number;
  
  openTimeoutMs?: number;
}

export class WsBridge {
  private conns = new Map<PortLike, Conn>();
  private kaInterval: number;
  private kaMisses: number;
  private openMs: number;

  constructor(
    private factory: WsFactory,
    private hooks: WsHooks,
    opts?: WsBridgeOptions,
  ) {
    this.kaInterval = opts?.keepaliveIntervalMs ?? 30_000;
    this.kaMisses = opts?.keepaliveMisses ?? 2;
    this.openMs = opts?.openTimeoutMs ?? 20_000;
  }

  get size(): number {
    return this.conns.size;
  }

  open(port: PortLike, url: string, protocols: string[], headers?: Array<[string, string]>): void {
    const plaintext = url.startsWith("ws://");
    /* #525: no scheme upgrade (see the header). */
    const target = url;
    if (plaintext) {
      this.hooks.trace({
        subsystem: "websocket",
        rule: "plaintext",
        original: url,
        result: target,
        resource: "websocket",
      });
    }
    const token = this.hooks.attempt(url, plaintext);
    const conn: Conn = {
      handle: null as unknown as WsHandle,
      token,
      url: target,
      ready: false,
      t0: Date.now(),
      pending: [],
      missed: 0,
      lastPong: 0,
      drainAcked: 0,
      traceId: DIAG.trace(),
      errored: false,
    };
    this.conns.set(port, conn);
    port.onmessage = (ev) => {
      const m = ev.data as { op?: string; data?: unknown; code?: number; reason?: string };
      const c = this.conns.get(port);
      if (!c) return;
      if (m?.op === "send") {
        if (c.ready) {
          this.send(port, c, m.data);
        } else {
          c.pending.push(m.data);
        }
      } else if (m?.op === "close") {
        try {
          c.handle.close(m.code ?? 1000, m.reason ?? "");
        } catch {
          this.end(port, 1006, false, "send failed");
        }
      }
    };
    try {
      conn.handle = this.factory.open(target, protocols, {
        onopen: (protocol) => {
          if (this.conns.get(port) !== conn) return;
          if (conn.openDeadline !== undefined) {
            clearTimeout(conn.openDeadline);
            conn.openDeadline = undefined;
          }
          conn.ready = true;
          this.hooks.onReady(conn.token, protocol, Date.now() - conn.t0);
          
          DIAG.stage(conn.traceId, "WS_OPEN", {
            url: target,
            category: "WEBSOCKET",
            message: "websocket open",
          });
          this.hooks.trace({ subsystem: "websocket", original: target, result: "open", resource: "websocket" });
          port.postMessage({ ev: "open", protocol });
          
          if (
            this.kaInterval > 0 &&
            typeof conn.handle.ping === "function" &&
            typeof conn.handle.lastPongAt === "function"
          ) {
            conn.lastPong = conn.handle.lastPongAt();
            conn.ka = setInterval(() => {
              if (this.conns.get(port) !== conn) return;
              const ponged = conn.handle.lastPongAt!();
              if (ponged > conn.lastPong) conn.missed = 0;
              else conn.missed++;
              conn.lastPong = ponged;
              if (conn.missed >= this.kaMisses) {
                this.end(port, 1006, false, "keepalive timeout");
                return;
              }
              if (!conn.handle.ping!()) this.end(port, 1006, false, "keepalive send failed");
            }, this.kaInterval);
          }
          
          for (const d of conn.pending.splice(0)) {
            if (!this.send(port, conn, d)) break;
          }
        },
        onmessage: (data) => {
          if (this.conns.get(port) !== conn) return;
          conn.missed = 0; /* any rx proves liveness (#61) */
          this.hooks.onBytes(conn.token, byteSize(data), 0);
          this.hooks.trace({ subsystem: "websocket", original: "rx", result: conn.url, resource: "websocket" });
          port.postMessage({ ev: "message", data });
        },
        onclose: (code, reason, clean) => this.end(port, code, clean !== false, reason),
        onerror: (err) => {
          if (this.conns.get(port) !== conn) return;
          
          if (!conn.errored) {
            conn.errored = true;
            DIAG.failure({
              traceId: conn.traceId,
              category: "WEBSOCKET",
              cause: "failure",
              severity: "error",
              stage: "WS_ERROR",
              message: "websocket error",
              technicalReason: String(err),
              url: target,
            });
          }
          port.postMessage({ ev: "error", error: String(err) });
          this.hooks.trace({ subsystem: "websocket", original: target, result: "error", resource: "websocket" });
          
          if (!conn.ready) this.end(port, 1006, false, String(err));
        },
      }, headers ?? []);
    } catch (err) {
      this.conns.delete(port);
      port.onmessage = null;
      this.hooks.onClose(token, 1006, false, 0);
      
      DIAG.failure({
        traceId: conn.traceId,
        category: "WEBSOCKET",
        cause: "failure",
        severity: "error",
        stage: "WS_CLOSE",
        message: "websocket open failed",
        technicalReason: String(err),
        url: target,
      });
      port.postMessage({ ev: "error", error: String(err) });
      port.postMessage({ ev: "close", code: 1006, clean: false });
      port.close();
    }
    if (this.openMs > 0 && this.conns.get(port) === conn) {
      
      conn.openDeadline = setTimeout(() => {
        if (this.conns.get(port) !== conn || conn.ready) return;
        port.postMessage({ ev: "error", error: "open timeout" });
        this.end(port, 1006, false, "open timeout");
      }, this.openMs);
    }
  }

  /** Teardown: close and forget every live connection. */
  closeAll(): void {
    for (const [port, conn] of [...this.conns]) {
      try {
        conn.handle.close(1000, "teardown");
      } catch {
        /* already gone */
      }
      this.end(port, 1000, true, "teardown");
    }
  }

  
  private send(port: PortLike, conn: Conn, data: unknown): boolean {
    try {
      conn.handle.send(data);
    } catch (err) {
      port.postMessage({ ev: "error", error: String(err) });
      this.end(port, 1006, false, "send failed");
      return false;
    }
    const sentBytes = byteSize(data);
    this.hooks.onBytes(conn.token, 0, sentBytes);
    
    let acked = sentBytes;
    if (typeof conn.handle.drainAt === "function") {
      const accepted = conn.handle.drainAt();
      if (typeof accepted === "number" && Number.isFinite(accepted) && accepted >= 0) {
        acked = Math.max(0, accepted - conn.drainAcked);
        conn.drainAcked = accepted;
      }
    }
    port.postMessage({ ev: "drain", bytes: acked });
    this.hooks.trace({ subsystem: "websocket", original: "tx", result: conn.url, resource: "websocket" });
    return true;
  }

  private end(port: PortLike, code: number, clean: boolean, reason?: string): void {
    const conn = this.conns.get(port);
    if (!conn) return;
    if (conn.ka !== undefined) clearInterval(conn.ka);
    if (conn.openDeadline !== undefined) clearTimeout(conn.openDeadline);
    this.conns.delete(port);
    port.onmessage = null;
    // Detach first: close() may synchronously report onclose/onerror.
    
    if (!clean) {
      try { conn.handle.close(1000, "bridge terminated"); } catch { /* already gone */ }
    }
    this.hooks.onClose(conn.token, code, clean, Date.now() - conn.t0);
    
    if (clean) {
      DIAG.stage(conn.traceId, "WS_CLOSE", {
        url: conn.url,
        category: "WEBSOCKET",
        message: "websocket closed",
      });
    } else {
      DIAG.failure({
        traceId: conn.traceId,
        category: "WEBSOCKET",
        cause: "failure",
        severity: "error",
        stage: "WS_CLOSE",
        message: "websocket closed abnormally",
        technicalReason: "close code " + code + (reason ? ": " + reason : ""),
        url: conn.url,
      });
    }
    if (!clean) {
      this.hooks.trace({
        subsystem: "websocket",
        original: conn.url,
        result: "abnormal close " + code + (reason ? ": " + reason : ""),
        resource: "websocket",
      });
    }
    port.postMessage({ ev: "close", code, clean, reason });
    port.close();
  }
}
