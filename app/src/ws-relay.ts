

import { DIAG } from "./diag";
import { relayOnReRegister, relaySendWs, relaySubscribe } from "./relayfetch";
import type { WsFactory } from "./wsbridge";

interface Conn {
  onopen: (protocol: string) => void;
  onmessage: (data: unknown) => void;
  onclose: (code: number, reason: string, clean?: boolean) => void;
  onerror: (error: string) => void;
  opened: boolean;
  closing: boolean;
  closeTimer: ReturnType<typeof setTimeout> | null;
  
  url: string;
}


function relayFailure(c: Conn, stage: "WS_CLOSE" | "WS_ERROR", message: string, technicalReason: string): void {
  DIAG.failure({
    category: "WEBSOCKET",
    cause: "failure",
    severity: "error",
    stage,
    message,
    technicalReason,
    url: c.url,
  });
}

const conns = new Map<number, Conn>();
let ridSeq = 0;

const CLOSE_FALLBACK_MS = 5000;

relayOnReRegister(() => {
  for (const [rid, c] of [...conns]) {
    drop(rid, c);
    relayFailure(c, "WS_CLOSE", "relay re-registered; websocket torn down", "relay re-registered");
    c.onerror("relay re-registered");
    if (c.opened) c.onclose(1006, "", false); /* #626: abnormal */
  }
});


function drop(rid: number, c: Conn): void {
  if (c.closeTimer !== null) clearTimeout(c.closeTimer);
  conns.delete(rid);
}

relaySubscribe((m) => {
  const msg = m as {
    type?: string;
    rid?: unknown;
    protocol?: string;
    data?: unknown;
    bin?: boolean;
    code?: number;
    reason?: string;
    error?: string;
  };
  if (typeof msg?.rid !== "number") return;
  const c = conns.get(msg.rid);
  if (!c) return;
  if (msg.type === "zl:wsOpen") {
    c.opened = true;
    c.onopen(msg.protocol ?? "");
  } else if (msg.type === "zl:wsData") {
    
    c.onmessage(
      msg.bin === true
        ? new Blob([(msg.data as Uint8Array).slice().buffer as ArrayBuffer])
        : (msg.data as string),
    );
  } else if (msg.type === "zl:wsClose") {
    drop(msg.rid, c);
    c.onclose(msg.code ?? 1006, msg.reason ?? "");
  } else if (msg.type === "zl:wsError") {
    
    drop(msg.rid, c);
    relayFailure(c, "WS_ERROR", "relay websocket error", msg.error ?? "relay ws failed");
    c.onerror(msg.error ?? "relay ws failed");
    if (c.opened) c.onclose(1006, "", false); /* #626: abnormal */
  }
});

function toU8(d: unknown): Uint8Array | null {
  if (d instanceof ArrayBuffer) return new Uint8Array(d);
  if (ArrayBuffer.isView(d)) {
    const v = d as ArrayBufferView;
    return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  }
  return null;
}

export const relayWsFactory: WsFactory = {
  open(url, protocols, h, headers) {
    const rid = ++ridSeq;
    const conn: Conn = {
      onopen: h.onopen,
      onmessage: h.onmessage,
      onclose: h.onclose,
      onerror: h.onerror,
      opened: false,
      closing: false,
      closeTimer: null,
      url,
    };
    conns.set(rid, conn);
    if (!relaySendWs({ type: "zl:wsRelay", rid, url, protocols, headers: headers ?? [] })) {
      conns.delete(rid);
      relayFailure(conn, "WS_ERROR", "relay channel unavailable", "zl:wsRelay could not be sent");
      throw new Error("relay channel unavailable");
    }
    return {
      send: (data) => {
        const c = conns.get(rid);
        
        if (!c || c.closing) return;
        if (typeof data === "string") {
          relaySendWs({ type: "zl:wsSend", rid, data, bin: false });
          return;
        }
        const u8 = toU8(data);
        if (u8) {
          relaySendWs({ type: "zl:wsSend", rid, data: u8, bin: true });
          return;
        }
        if (data instanceof Blob) {
          
          void data
            .arrayBuffer()
            .then((ab) => {
              const cu = conns.get(rid);
              if (cu && !cu.closing) {
                relaySendWs({ type: "zl:wsSend", rid, data: new Uint8Array(ab), bin: true });
              }
            })
            .catch(() => {});
        }
      },
      close: (code, reason) => {
        const c = conns.get(rid);
        if (!c || c.closing) return;
        c.closing = true;
        if (!relaySendWs({ type: "zl:wsClose", rid, code, reason: reason ?? "" })) {
          conns.delete(rid);
          relayFailure(c, "WS_CLOSE", "relay channel died during close", "zl:wsClose could not be sent");
          c.onclose(1006, "relay channel died");
          return;
        }
        
        c.closeTimer = setTimeout(() => {
          if (conns.get(rid) !== c) return;
          conns.delete(rid);
          c.onclose(code, reason ?? "");
        }, CLOSE_FALLBACK_MS);
      },
    };
  },
};
