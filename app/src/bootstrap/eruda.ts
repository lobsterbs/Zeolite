/* Eruda bridge: the controlling worker relays zl:erudaCtl from the
   shell; this shim loads eruda into the page realm and inits it. Only
   messages from the controller are believed, same as findload. */
export function applyEruda(w: Record<string, unknown>): void {
  const nav = w.navigator as
    | {
        serviceWorker?: {
          controller?: unknown;
          addEventListener: (t: string, f: (ev: MessageEvent) => void) => void;
        };
      }
    | undefined;
  const sw = nav && nav.serviceWorker;
  const ctl = (w as { __zlSwCtl?: unknown }).__zlSwCtl || (sw && sw.controller);
  if (!sw || !ctl) return;
  sw.addEventListener("message", (ev: MessageEvent) => {
    if (ev.source !== ctl) return;
    const m = ev.data as { type?: string; src?: string } | null;
    if (!m || m.type !== "zl:erudaCtl") return;
    const reply = (r: Record<string, unknown>): void => {
      try {
        const p = ev.ports && ev.ports[0];
        if (p) (p as MessagePort).postMessage(r);
      } catch {
        /* port detached */
      }
    };
    const wE = w as { eruda?: { init?: () => void; toggle?: () => void } };
    if (wE.eruda && typeof wE.eruda.toggle === "function") {
      try {
        wE.eruda.toggle();
      } catch {
        /* page realm threw */
      }
      reply({ ok: true, state: "toggled" });
      return;
    }
    const doc = w.document as
      | {
          head?: { appendChild(c: unknown): unknown } | null;
          createElement(t: string): unknown;
          querySelector(s: string): unknown;
        }
      | undefined;
    if (!doc || !doc.head || !doc.createElement) {
      reply({ ok: false, error: "no document in page realm" });
      return;
    }
    if (doc.querySelector("script[data-zl-eruda]")) {
      reply({ ok: true, state: "loading" });
      return;
    }
    let src = "/eruda.js";
    if (typeof m.src === "string" && m.src.length > 0 && m.src.length < 2048) {
      try {
        const u = new URL(m.src, (w.location as Location).href);
        if (u.origin === (w.location as Location).origin) src = u.pathname + u.search;
      } catch {
        /* keep default */
      }
    }
    const s = doc.createElement("script") as {
      setAttribute(n: string, v: string): void;
      src: string;
      onload: (() => void) | null;
      onerror: (() => void) | null;
    };
    s.setAttribute("data-zl-eruda", "1");
    s.src = src;
    const setTimeoutFn = w.setTimeout as (f: () => void, ms: number) => unknown;
    const clearTimeoutFn = w.clearTimeout as (t: unknown) => void;
    let settled = false;
    const timer = setTimeoutFn(() => {
      if (settled) return;
      settled = true;
      reply({ ok: false, error: "eruda.js load timed out (CSP?)" });
    }, 10000);
    s.onload = () => {
      if (settled) return;
      settled = true;
      clearTimeoutFn(timer);
      if (wE.eruda && typeof wE.eruda.init === "function") {
        try {
          wE.eruda.init();
        } catch {
          /* init threw */
        }
        reply({ ok: true, state: "loaded" });
      } else {
        reply({ ok: false, error: "eruda script ran but did not register" });
      }
    };
    s.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeoutFn(timer);
      reply({ ok: false, error: "eruda.js failed to load (CSP?)" });
    };
    try {
      doc.head.appendChild(s);
    } catch {
      if (!settled) {
        settled = true;
        clearTimeoutFn(timer);
        reply({ ok: false, error: "could not append eruda script" });
      }
    }
  });
}
