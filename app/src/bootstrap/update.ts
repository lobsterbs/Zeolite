

export function updateNoticeHandler(w: Record<string, unknown>): (ev: MessageEvent) => void {
  let lastSha: string | null = null;
  return (ev: MessageEvent): void => {
    const d = ev.data as { type?: unknown; sha?: unknown; version?: unknown } | null;
    if (!d || d.type !== "zl:engineUpdate" || typeof d.sha !== "string") return;
    if (d.sha === lastSha) return;
    lastSha = d.sha;
    try {
      const ss = w.sessionStorage as Storage;
      if (ss.getItem("zlUpd") === d.sha) return;
      ss.setItem("zlUpd", d.sha);
    } catch {
      /* storage unavailable: still notify below */
    }
    const con = w.console as { info?: (m: string) => void } | undefined;
    if (con && typeof con.info === "function") {
      con.info("[zeolite] engine updated (" + d.sha + "); reload the page to pick it up");
    }
    try {
      const de = (w as unknown as { dispatchEvent?: (e: Event) => boolean }).dispatchEvent;
      if (typeof de === "function") {
        de(new CustomEvent("zl:engineUpdate", { detail: { sha: d.sha, version: d.version } }));
      }
    } catch {
      /* CustomEvent unavailable: the console note above still fired */
    }
  };
}

export function applyUpdateNotice(w: Record<string, unknown>): void {
  const nav = w.navigator as
    | { serviceWorker?: { addEventListener?: (t: string, f: (ev: MessageEvent) => void) => void } }
    | undefined;
  const ns = nav && nav.serviceWorker;
  if (!ns || typeof ns.addEventListener !== "function") return;

  ns.addEventListener("message", updateNoticeHandler(w));
}
