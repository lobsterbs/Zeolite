

import { DIAG } from "./diag";
import { netLog, netLogPush, type NetEntry } from "./netlog";
import { openWebSocket } from "./transport";
import { relayWsFactory } from "./ws-relay";
import { traceDecision } from "./tracing";
import { WsBridge, type WsHooks } from "./wsbridge";

function bridgeHooks(transport: "NativeTransit" | "Relay", internalUrl: string): WsHooks {
  return {
    attempt: (url, upgraded) => {
      
      const traceId = DIAG.trace();
      DIAG.emit({
        category: "WEBSOCKET",
        cause: "proxy",
        severity: "info",
        message: "page websocket open attempt",
        url,
        traceId,
        requestId: traceId,
      });
      return {
        url,
        upgraded,
        entry: null as NetEntry | null,
        bytes: 0,
        traceId,
      };
    },
    onReady: (token, protocol, ms) => {
      const t = token as { url: string; entry: NetEntry | null; traceId: string };
      netLogPush({
        method: "WS",
        traceId: t.traceId,
        path: "(ws bridge)",
        dest: t.url,
        status: 101,
        ms,
        bytes: 0,
        verdict: "ws" + (protocol ? " proto " + protocol : ""),
        rtype: "WEBSOCKET",
        transport,
        detail: { internalUrl, ttfb: ms },
      });
      t.entry = netLog[netLog.length - 1];
    },
    onBytes: (token, rx, tx) => {
      const t = token as { entry: NetEntry | null; bytes: number };
      t.bytes += rx + tx;
      if (t.entry) t.entry.bytes = t.bytes;
    },
    onClose: (token, code, clean, ms) => {
      const t = token as { url: string; bytes: number; traceId: string };
      
      netLogPush({
        method: "WS",
        traceId: t.traceId,
        path: "(ws bridge)",
        dest: t.url,
        status: code,
        ms,
        bytes: t.bytes,
        verdict: clean ? "ws:closed" : "ws:aborted",
        err: clean ? undefined : "abnormal close " + code,
        rtype: "WEBSOCKET",
        transport,
        detail: { internalUrl, ttfb: ms },
      });
    },
    trace: (d) => void traceDecision(d),
  };
}

export const wsBridge = new WsBridge(
  {
    open: (url, protocols, h, headers) =>
      openWebSocket(
        url,
        protocols,
        {
          onopen: (p) => h.onopen(p),
          onmessage: (d) => h.onmessage(d),
          onclose: (c, r) => h.onclose(c, r),
          onerror: (e) => h.onerror(e),
        },
        headers,
      ),
    
  },
  bridgeHooks("NativeTransit", "(wisp stream)"),
);


export const wsRelayBridge = new WsBridge(relayWsFactory, bridgeHooks("Relay", "(relay ws)"));
