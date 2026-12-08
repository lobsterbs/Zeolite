

import { swc } from "./siteid";
import { validateWsClose } from "../ws-close";
import { wsPayload } from "../ws-payload";
import { NativeURL } from "./anchorshim";


function wsProtocolsList(protocols: unknown): string[] {
  let list: unknown[];
  if (protocols === undefined || protocols === null) list = [];
  else if (typeof protocols === "string") list = [protocols];
  else if (Array.isArray(protocols)) list = protocols;
  else if (typeof (protocols as unknown as { [Symbol.iterator]?: unknown })[Symbol.iterator] === "function")
    list = Array.from(protocols as unknown as Iterable<unknown>);
  else list = [protocols];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tok of list) {
    const s = String(tok);
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(s) || seen.has(s))
      throw new DOMException("subprotocol", "SyntaxError");
    seen.add(s);
    out.push(s);
  }
  return out;
}

export function applyWs(w: Record<string, unknown>): void {
/* ---- WebSocket ---------------------------------------------------- */


{
  const OWS = w.WebSocket as
    | (new (u: string, p?: string | string[]) => WebSocket)
    | undefined;
  if (OWS) {
    const LJWS = function (url: string, protocols?: string | string[]) {
      let u: URL;
      
      const base =
        (w.document as { baseURI?: string } | undefined)?.baseURI ||
        (w.location as { href?: string } | undefined)?.href;
      try {
        u = new NativeURL(url, base);
      } catch {
        throw new DOMException(url, "SyntaxError");
      }
      
      if (u.protocol === "http:") u.protocol = "ws:";
      else if (u.protocol === "https:") u.protocol = "wss:";
      if (!/^wss?:$/.test(u.protocol)) {
        return new OWS(url, protocols);
      }
      if (u.href.includes("#")) {
        throw new DOMException(url, "SyntaxError");
      }
      
      const protoList = wsProtocolsList(protocols);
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
  const h = (es as unknown as Record<string, unknown>)["on" + e.type] as
    | ((ev: Event) => void)
    | undefined;
  try {
    if (h) h.call(es, e);
  } catch { /* contained, like a native listener */ }
};
const disp = (e: Event) => {
  q = q.then(() => {
    fire(e);
  });
};
      ch.port1.onmessage = (ev) => {
        
        const m = ev.data as {
          ev: string;
          data?: unknown;
          code?: number;
          clean?: boolean;
          protocol?: string;
          bytes?: number;
        };
        
        if (m.ev === "open") {
          if (wsState >= 2) return;
          wsState = 1;
          proto = m.protocol ?? "";
          disp(new Event("open"));
        } else if (m.ev === "message") {
          if (wsState >= 2) return;
          q = q.then(async () => {
            let data: unknown = m.data;
            if (binType === "arraybuffer" && data instanceof Blob) {
              data = await data.arrayBuffer();
            }
            fire(new MessageEvent("message", { data, origin: u.origin }));
          });
        } else if (m.ev === "drain") {
          
          if (typeof m.bytes === "number" && Number.isSafeInteger(m.bytes) && m.bytes >= 0)
            bufferedBytes = Math.max(0, bufferedBytes - m.bytes);
        } else if (m.ev === "error") {
          
          wsState = 3;
          disp(new Event("error"));
        } else if (m.ev === "close") {
          wsState = 3;
          disp(new CloseEvent("close", { code: m.code, wasClean: m.clean }));
        } else if ((m as { ok?: unknown }).ok === false) {
          
          wsState = 3;
          disp(new Event("error"));
          disp(new CloseEvent("close", { code: 1006, wasClean: false }));
        }
      };
      const ctl = swc();
      if (!ctl) {
        
        wsState = 3;
        disp(new Event("error"));
        disp(new CloseEvent("close", { code: 1006, wasClean: false }));
      } else {
        ctl.postMessage(
          {
            type: "zl:wsOpen",
            
            url: u.href,
            protocols: protoList,
          },
          [ch.port2],
        );
      }

      Object.defineProperties(es, {
        readyState: { get: () => wsState },
        
        url: { value: u.href },
        protocol: { get: () => proto },
        
        extensions: { get: () => "" },
        binaryType: {
          get: () => binType,
          set: (v: string) => {
            if (v === "blob" || v === "arraybuffer") binType = v;
          },
        },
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
            if (wsState === 0) throw new DOMException("State", "InvalidStateError");
            if (wsState >= 2) { bufferedBytes += payload.bytes; return; }
            ch.port1.postMessage({ op: "send", data: payload.data });
            bufferedBytes += payload.bytes;
          },
        },
        
        bufferedAmount: { get: () => bufferedBytes },
      });
      return es;
    } as unknown as new (u: string, p?: string | string[]) => WebSocket;
    Object.assign(LJWS as unknown as Record<string, unknown>, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3, prototype: OWS.prototype });
    (w as { WebSocket?: unknown }).WebSocket = LJWS;
  }
}

}
