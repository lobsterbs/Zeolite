/* Per-realm virtual-origin marker + message-event origin filter (#130). The
   engine serves every virtual site from one real origin, so a natively
   delivered frame message arrives with the ENGINE origin and a real
   ev.source; this module makes the page-realm surface look unproxied:
   - the marker: the bootstrap asks the engine controller
     (zl:getVirtualOrigin) for THIS client's own virtual origin, recovered
     worker-side from the client's engine route, never from a page-supplied
     claim, and installs it as a non-enumerable window.__zlVO.
   - the filter: page-registered "message" listeners (addEventListener and
     window.onmessage) receive events whose source is re-labelled with the
     shared contentWindow proxy when the sender is a child this realm has
     already read through contentWindow (#132 identity: gstatic's channel
     establisher checks ev.source === iframe.contentWindow, and the shimmed
     getter hands out the proxy). ev.origin deliberately stays the native
     ENGINE origin for same-virtual-site senders (#132 follow-up: recipients such
     establishers derive the origin they expect from the rewritten src/co=
     URLs, which point at the engine; a virtual-origin relabel made every
     origin check fail and the setup port was never taken, so the widget timed
     out). A cross-virtual-site child frame is the exception (#451): challenge
     providers keep a provider-direct script src for self-location, so their
     widgets expect the sender's virtual origin and the filter relabels ev.origin
     accordingly. Events from the engine itself (worker pushes, unmarked frames,
     native child realms) keep their native origin and source.
   Deliberate tradeoffs (#32 relaxation, user-authorized): page-realm scripts
   can read their own site's origin from __zlVO at runtime (the destination
   still never enters the injected init script); the marker no longer drives
   an origin relabel (see the filter note), it only feeds the sender-side
   parity checks in postmsg. Without a controller, or when the reply never
   lands, the module installs nothing and listeners keep the native
   engine-origin view.
 */

import { swc } from "./siteid";
import { childProxyByFrame, onlyStashlessProxy, patchRawChildPm } from "./postmsg";

/* #451: worker-pushed frame virtual origins, keyed by every engine URL the
   frame can commit (the codec route and the query-route clean URL). The
   worker knows a frame's destination at serve time even when the frame is
   served verbatim with no bootstrap, so it never installs __zlVO itself;
   this cache is how the recipient learns that sender's virtual origin. */
const frameVOs = new Map<string, string>();
const frameVORoutes = new Map<string, string>();
const FRAME_VO_CAP = 256;

function noteFrameVO(keys: unknown, vo: unknown, voRoute: unknown): void {
  if (!Array.isArray(keys) || typeof vo !== "string" || !vo) return;
  for (const k of keys) {
    if (typeof k !== "string" || !k) continue;
    if (frameVOs.size >= FRAME_VO_CAP && !frameVOs.has(k)) {
      frameVOs.clear();
      frameVORoutes.clear();
    }
    frameVOs.set(k, vo);
    if (typeof voRoute === "string" && voRoute) frameVORoutes.set(k, voRoute);
  }
}

export function applyVirtualOrigin(w: Record<string, unknown>): void {
  const ctl = swc();
  if (!ctl) return;
  /* #714 gsign-b10: raw-frame mode (siteconfig raw-frame-identity) keeps
     ev.source the real window: the contentWindow getter returns raw in
     this mode too, so the raw identity comparison holds natively and
     the minted-proxy replacement below must not run (it would flip the
     identity back to proxy-vs-raw). Origin relabeling and the raw
     sender's postMessage patch stay active. */
  let rawIdentity = false;
  try {
    rawIdentity = (w as { __ZL?: { rawFrame?: string } }).__ZL?.rawFrame === "on";
  } catch {
    rawIdentity = false;
  }
  let real = "";
  try {
    real = (w.location as Location | undefined)?.origin ?? "";
  } catch {
    return;
  }
  if (!real) return;

  /* ---- marker: this realm's own virtual origin ------------------ */
  const ch = new MessageChannel();
  ch.port1.onmessage = (ev) => {
    const vo = (ev.data as { vo?: unknown }).vo;
    if (typeof vo !== "string" || !vo) return;
    try {
      Object.defineProperty(w, "__zlVO", { value: vo, configurable: true });
    } catch {
      /* sealed or pre-occupied: the filter stays inert for this sender */
    }
  };
  try {
    ctl.postMessage({ type: "zl:getVirtualOrigin" }, [ch.port2]);
  } catch {
    return; // no channel: no marker, and no filter to feed
  }

  /* #451: cache the worker's frame-VO pushes (zl:frameVO) so the relabel
     below can name an unbootstrapped sender's virtual origin. */
  try {
    const sw = (navigator as { serviceWorker?: ServiceWorkerContainer }).serviceWorker;
    sw?.addEventListener("message", (ev: MessageEvent) => {
      const d = ev.data as { type?: unknown; keys?: unknown; vo?: unknown; voRoute?: unknown } | null;
      if (d && d.type === "zl:frameVO") noteFrameVO(d.keys, d.vo, d.voRoute);
    });
  } catch {
    /* no serviceWorker surface: the cache stays empty, senders without a
       marker keep the engine origin */
  }

  /* ---- filter: re-label engine-origin message event sources ------ */
  const relabel = (ev: unknown): unknown => {
    const e = ev as { origin?: unknown; source?: unknown };
    if (!e || e.origin !== real) return ev;
    /* #132 identity: the strict channel establisher compares
       ev.source with a LIVE iframe.contentWindow read. The shimmed
       getter and this relabel share one per-child proxy cache, and
       a miss is allowed to MINT the entry when the sender is one
       of this document frame children, so the first delivered
       event and every later read converge on the same proxy
       instead of racing raw-vs-proxy while the anchor is rebuilt
       (the widget timed out on exactly that loop). Strangers stay
       raw. */
    const src = e.source;
    /* #451: patch a stashless same-origin sender's postMessage slot so
       page replies to ev.source deliver instead of throwing on the
       virtual targetOrigin. */
    if (src && typeof src === "object" && (src as object) !== (w as object)) {
      try {
        if (typeof (src as Record<string, unknown>).__zlNativePM !== "function") {
          patchRawChildPm(src as Record<string, unknown>, real);
        }
      } catch { /* cross-origin: skip */ }
      /* #714 gsign-b10: raw-frame mode keeps ev.source the real window
         (contentWindow is raw too, so the identity holds natively);
         skip the proxy mint and the replacement. */
      if (!rawIdentity) {
        const px = childProxyByFrame(w, real, src);
        if (px) {
          try {
            Object.defineProperty(e, "source", { get: () => px, configurable: true });
          } catch {
            /* not redefinable: the listener sees the raw window */
          }
        }
      }
    }
    /* #451: relabel ev.origin to the sender's VIRTUAL origin for cross-
       virtual-site engine frames. Challenge providers (Turnstile's challenge
       frame is challenges.cloudflare.com while the page is the embedded site)
       keep a provider-direct <script src> for self-location (url_attrs.rs
       carve-out), so the page-side widget derives its expected origin from
       that raw src and checks ev.origin against the sender's virtual origin.
       Same-virtual-site senders keep the engine origin (see below). */
    const own = (w as Record<string, unknown>).__zlVO;
    let svo: unknown;
    let href: string | undefined;
    if (src && typeof src === "object" && (src as object) !== (w as object)) {
      try {
        svo = (src as Record<string, unknown>).__zlVO;
      } catch {
        svo = undefined; /* cross-origin sender: keep engine origin */
      }
      try {
        href = ((src as { location?: Location }).location as Location | undefined)?.href;
      } catch {
        href = undefined; /* opaque sender */
      }
      if ((typeof svo !== "string" || !svo) && href) {
        /* Verbatim challenge frames carry no marker; the worker's
           serve-time push named their virtual origin by committed URL. */
        svo = frameVOs.get(href);
      }
    } else if (src && (src as object) === (w as object)) {
      /* An unbootstrapped frame invokes this realm's wrapped postMessage,
         so the browser stamps ev.source as THIS window; the real sender is
         unidentifiable from the event. If exactly one known frame virtual
         origin differs from this realm's, that frame is the only candidate
         sender - relabel to it. Ambiguous or empty: keep the engine
         origin (honest fallback). */
      let cand: string | null = null;
      let n = 0;
      for (const v of new Set(frameVOs.values())) {
        if (v !== own) {
          cand = v;
          n++;
        }
      }
      if (n === 1) {
        svo = cand;
        for (const [k, v] of frameVOs) {
          if (v === cand) {
            href = k;
            break;
          }
        }
        /* #451: present the sole stashless child proxy as ev.source so the
           widget's ev.source === contentWindow check passes (both sides
           come from the same proxy cache). #714 gsign-b10: raw-frame
           mode keeps the raw window - the contentWindow getter is raw
           there, so the raw comparison holds natively. */
        if (!rawIdentity) {
          const spx = onlyStashlessProxy(real);
          if (spx) {
            try {
              Object.defineProperty(e, "source", { get: () => spx, configurable: true });
            } catch {
              /* not redefinable: the listener sees the raw window */
            }
          }
        }
      }
    }
    if (typeof svo === "string" && svo && svo !== own) {
      /* The widget's expected origins are URL literals rewritten to codec
         routes, so present the sender origin in the same encoded shape;
         fall back to the plain virtual origin. */
      const label = (href && frameVORoutes.get(href)) || svo;
      try {
        Object.defineProperty(e, "origin", { get: () => label, configurable: true });
      } catch {
        /* not redefinable: the listener sees the engine origin */
      }
    }
    /* #132 follow-up: ev.origin otherwise deliberately stays the native
       ENGINE origin. Channel establishers (reCAPTCHA gstatic among them)
       derive the origin they expect from the rewritten src/co= URLs,
       which point at the engine; relabeling those to the sender's virtual
       origin made every origin check fail and the setup port was
       never taken (the widget timed out on exactly that). Same-virtual-
       site frames share that shape, so they keep the engine origin. */
    return ev;
  };

  const nativeAdd = (w.addEventListener as (...a: unknown[]) => unknown).bind(w);
  const nativeRemove = (w.removeEventListener as (...a: unknown[]) => unknown).bind(w);
  /* #472: key by (callback, capture) and reuse the wrapper - the old
     raw-callback key minted a fresh wrapper per add (double delivery
     on a repeated add) and removal only ever hit the newest one. */
  const fwd = new WeakMap<object, Map<boolean, (this: unknown, ev: unknown) => unknown>>();
  const capOf = (o: unknown): boolean =>
    !!o && (typeof o === "object" ? !!(o as { capture?: unknown }).capture : true);
  /* #268: relabel both listener shapes - a callback function and an
     EventListener object with handleEvent. */
  const isListener = (l: unknown): l is object =>
    typeof l === "function" ||
    (!!l && typeof (l as { handleEvent?: unknown }).handleEvent === "function");
  const addWrap = function (...a: unknown[]): unknown {
    if (a[0] === "message" && isListener(a[1])) {
      const orig = a[1] as object;
      const cap = capOf(a[2]);
      let byCap = fwd.get(orig);
      if (!byCap) {
        byCap = new Map();
        fwd.set(orig, byCap);
      }
      let f = byCap.get(cap);
      if (!f) {
        f = function (this: unknown, ev: unknown) {
          const r = relabel(ev);
          if (typeof orig === "function") (orig as (e: unknown) => unknown).call(this, r);
          else (orig as { handleEvent: (e: unknown) => unknown }).handleEvent(r);
        };
        byCap.set(cap, f);
      }
      return nativeAdd(a[0], f, a[2]);
    }
    return nativeAdd(...a);
  };
  const remWrap = function (...a: unknown[]): unknown {
    const f =
      a[0] === "message" && isListener(a[1])
        ? fwd.get(a[1] as object)?.get(capOf(a[2]))
        : undefined;
    return nativeRemove(a[0], f ?? a[1], a[2]);
  };
  /* ponytail: no half-install restore - addEventListener and
     removeEventListener are same-class Window accessors, they fail
     together; a realm where only one is configurable would strand
     registered listeners, add restore logic if that ever shows up. */
  try {
    Object.defineProperty(w, "addEventListener", { value: addWrap, configurable: true });
    Object.defineProperty(w, "removeEventListener", { value: remWrap, configurable: true });
  } catch {
    /* read-only: listeners see the engine origin (documented) */
  }

  /* window.onmessage: the handler slot is the property itself, so
     the stored value is the relaying wrapper (an honest identity
     drift: code reading window.onmessage back sees the wrapper). */
  let onmsg: ((ev: unknown) => unknown) | null = null;
  try {
    Object.defineProperty(w, "onmessage", {
      configurable: true,
      enumerable: true,
      get: () => onmsg,
      set: (fn: unknown) => {
        onmsg =
          typeof fn === "function"
            ? (ev: unknown) => (fn as (e: unknown) => unknown).call(w, relabel(ev))
            : null;
      },
    });
  } catch {
    /* read-only: onmessage sees the engine origin (documented) */
  }
}
