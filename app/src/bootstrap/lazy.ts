
/* #821: on-demand shim payload channel. Non-load-bearing shims (the engine
   update notice, the page-error reporter) live in dist/lazy-shims.js and
   install on first use instead of at boot. Identity/location/storage shims
   stay eager in bootstrap.ts. */
export function applyLazy(w: Record<string, unknown>): void {
  const addEvt = w.addEventListener as ((t: string, f: (ev: Event) => void) => void) | undefined;
  const nav = w.navigator as
    | { serviceWorker?: { controller?: unknown; addEventListener?: (t: string, f: (ev: MessageEvent) => void) => void } }
    | undefined;
  const sw = nav && nav.serviceWorker;
  const ctl = ((w as { __zlSwCtl?: unknown }).__zlSwCtl || (sw && sw.controller)) as
    | { postMessage?: (m: unknown) => void }
    | undefined;
  const want = (name: string): void => {
    try {
      ctl?.postMessage?.({ type: "zl:wantLazy", name });
    } catch {
      /* no channel */
    }
  };
  const stash: Record<string, unknown[]> = {};
  const done = new Set<string>();
  const asked = new Set<string>();
  const ask = (name: string): void => {
    if (done.has(name) || asked.has(name)) return;
    asked.add(name);
    want(name);
  };
  const reg = (): Record<string, (replay?: unknown[]) => void> | undefined =>
    (w as Record<string, unknown>).__zlLazyShims as Record<string, (replay?: unknown[]) => void> | undefined;
  const install = (name: string): void => {
    if (done.has(name)) return;
    done.add(name);
    const f = reg()?.[name];
    if (typeof f === "function") {
      try {
        f(stash[name]);
      } catch {
        /* shim stays off */
      }
    }
    delete stash[name];
  };
  const push = (name: string, ev: unknown, cap: number): void => {
    const a = (stash[name] ??= []);
    a.push(ev);
    if (a.length > cap) a.shift();
  };
  if (sw && ctl && typeof sw.addEventListener === "function") {
    sw.addEventListener("message", (ev: MessageEvent) => {
      if (ev.source !== ctl) return;
      const m = ev.data as { type?: unknown; name?: unknown; code?: unknown } | null;
      if (!m || typeof m.type !== "string") return;
      if (m.type === "zl:lazy" && typeof m.name === "string" && typeof m.code === "string") {
        try {
          if (!reg()) (w.eval as (s: string) => unknown)(m.code);
          install(m.name);
        } catch {
          /* payload eval failed: shim stays off */
        }
        return;
      }
      if (m.type === "zl:engineUpdate" && !done.has("update")) {
        push("update", ev, 4);
        ask("update");
      }
    });
  }
  if (typeof addEvt === "function") {
    const onEvt = (ev: Event): void => {
      if (done.has("pageerr")) return;
      push("pageerr", ev, 8);
      ask("pageerr");
    };
    addEvt("error", onEvt);
    addEvt("unhandledrejection", onEvt);
  }
}
