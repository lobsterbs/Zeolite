/* WebSocket bridge: ws(s):// is routed through the engine controller
   (zl:wsOpen) with native event semantics. Split out of the
   bootstrap entry. Issue #32: the shim no longer knows (or holds) the
   real site origin - a same-origin ws URL stays engine-local on the
   page side, and the SW retargets it via the sender's own virtual
   context (#33). The page's ws.url property and message event origins
   therefore report engine-origin URLs as written, never the target. */

import { swc } from "./siteid";
import { validateWsClose } from "../ws-close";
import { wsPayload } from "../ws-payload";
import { NativeURL } from "./anchorshim";

/* #419: normalize the second constructor argument the way the
   native constructor does: undefined/null -> [], a string -> one
   token, a sequence -> its items, anything else (the options
   object Colyseus passes) -> one coerced token, which fails the
   token check and throws SyntaxError like native instead of
   concatenating a garbage entry into the bridge array. */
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
/* The SW cannot intercept WebSocket upgrades, so ws(s):// URLs are
   bridged: this shim posts zl:wsOpen to the controlling SW with a
   dedicated port. The SW opens the connection through the libcurl
   transport (TLS terminates there; a raw wisp TCP stream runs
   underneath) and relays open/message/error/close back over the port.
   Event semantics match the native constructor, so reconnecting
   libraries keep working. Non-ws schemes go to the native ctor. */

{
  const OWS = w.WebSocket as
    | (new (u: string, p?: string | string[]) => WebSocket)
    | undefined;
  if (OWS) {
    const LJWS = function (url: string, protocols?: string | string[]) {
      let u: URL;
      /* #279: resolve what the page wrote against the calling
         realm base (the native constructor demands an absolute
         URL; the engine accepts the relative references
         same-origin apps use), then apply the native URL
         semantics: http(s) maps to ws(s) per the WHATWG
         constructor rule, any other scheme falls through to the
         native constructor (which refuses it), and a fragment
         fails like native. */
      const base =
        (w.document as { baseURI?: string } | undefined)?.baseURI ||
        (w.location as { href?: string } | undefined)?.href;
      try {
        u = new NativeURL(url, base);
      } catch {
        throw new DOMException(url, "SyntaxError");
      }
      /* WHATWG constructor rule: http maps to ws and https maps
         to wss whether the scheme was explicit or implied by the
         base (#546: the Chromium differential suite proved the old
         explicit-http throw diverged; Chromium constructs ws://
         from an http: argument). */
      if (u.protocol === "http:") u.protocol = "ws:";
      else if (u.protocol === "https:") u.protocol = "wss:";
      if (!/^wss?:$/.test(u.protocol)) {
        return new OWS(url, protocols);
      }
      if (u.href.includes("#")) {
        throw new DOMException(url, "SyntaxError");
      }
      /* #419: validate and normalize the subprotocol list here,
         before anything reaches the bridge. */
      const protoList = wsProtocolsList(protocols);
      const es = new EventTarget() as unknown as WebSocket;
      /* instanceof parity: the EventTarget keeps its internal slots
         and adopts the real prototype; own plain on-handler props
         shadow the prototype's brand-checked accessors so fire()
         still reads plain data. */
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
      /* The EventTarget has no native on* event-handler slots, so the
   raw property handlers fire after the registered listeners
   (native interleaves in registration order), contained so a
   throwing handler cannot kill the event queue. */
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
        /* This port is dedicated to the bridge: every message on it
           comes from the engine and always carries the fields its ev
           name promises (open: protocol, close: code/clean). */
        const m = ev.data as {
          ev: string;
          data?: unknown;
          code?: number;
          clean?: boolean;
          protocol?: string;
          bytes?: number;
        };
        /* Native parity: once CLOSING/CLOSED no further open or
           message events fire (a late engine open or a message
           racing a close is dropped). */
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
          /* #462/#546: the bridge acknowledges accepted bytes. Without a
             transport write-acceptance surface (the vendored transports
             today) the ack is the send-returned bridge acceptance, so
             bufferedAmount is a transport-accepted-bytes ESTIMATE, not
             native network backpressure; with the optional drainAt()
             seam wired transport-side, the acks carry real acceptance
             deltas. Either way the page counter never underflows. */
          if (typeof m.bytes === "number" && Number.isSafeInteger(m.bytes) && m.bytes >= 0)
            bufferedBytes = Math.max(0, bufferedBytes - m.bytes);
        } else if (m.ev === "error") {
          /* WHATWG fail-the-connection: readyState reaches CLOSED
             before the error event fires (#546 differential caught
             the shim reporting CONNECTING at error time). */
          wsState = 3;
          disp(new Event("error"));
        } else if (m.ev === "close") {
          wsState = 3;
          disp(new CloseEvent("close", { code: m.code, wasClean: m.clean }));
        } else if ((m as { ok?: unknown }).ok === false) {
          /* #755 residual: the control plane's top-level catch answers
             an unexpected zl:wsOpen handler throw with {ok:false} on
             this port; every other failure path posts ev:"error"/"close"
             (wsPreBridgeFail, the bridge), so an unrecognized control
             reply here means the socket died at the seam. Fail like a
             dead endpoint instead of staying CONNECTING forever (the
             QR-spin class). */
          wsState = 3;
          disp(new Event("error"));
          disp(new CloseEvent("close", { code: 1006, wasClean: false }));
        }
      };
      const ctl = swc();
      if (!ctl) {
        /* No controller: fail the way a dead ws endpoint would. */
        wsState = 3;
        disp(new Event("error"));
        disp(new CloseEvent("close", { code: 1006, wasClean: false }));
      } else {
        ctl.postMessage(
          {
            type: "zl:wsOpen",
            /* The URL as written: engine-local for same-origin sockets
               (the SW retargets it), the page's own cross-origin
               choice otherwise. */
            url: u.href,
            protocols: protoList,
          },
          [ch.port2],
        );
      }

      Object.defineProperties(es, {
        readyState: { get: () => wsState },
        /* #546: the URL the constructor resolved, serialized per the
           native rules: base resolution, the scheme-less http(s)->ws(s)
           switch, explicit ws/wss kept as written, fragments refused
           (WHATWG throws on a non-null fragment, so the serialized
           value can never carry one). The page constructed this
           string, so nothing new leaks page-side; the SW decodes its
           destination from its own virtual context, and engine-side
           logs keep engine-side identity - the property is never
           re-minted into a route and never the retargeted destination. */
        url: { value: u.href },
        protocol: { get: () => proto },
        /* The prototype getter is brand-checked and would throw on this
           EventTarget; the bridge negotiates no extensions. */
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
        /* Counts queued bytes until the transport accepts each frame.
           #546: with no transport write-acceptance surface (the vendored
           transports today) the drain acks are bridge-queue accounting;
           with the optional WsHandle.drainAt() seam wired, they carry
           the transport's accepted-byte deltas. The transport's remote
           network backlog is not observable in either case. */
        bufferedAmount: { get: () => bufferedBytes },
      });
      return es;
    } as unknown as new (u: string, p?: string | string[]) => WebSocket;
    Object.assign(LJWS as unknown as Record<string, unknown>, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3, prototype: OWS.prototype });
    (w as { WebSocket?: unknown }).WebSocket = LJWS;
  }
}

}
