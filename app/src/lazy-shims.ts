
import { pageErrHandler } from "./bootstrap/pageerr";
import { updateNoticeHandler } from "./bootstrap/update";

/* #821: on-demand shim payload. Fetched by the SW and eval'd in the page by
   bootstrap/lazy.ts on first use; each installer takes the stashed events
   that fired before the payload arrived and replays them. */
const w = window as unknown as Record<string, unknown>;

w.__zlLazyShims = {
  update: (replay?: unknown[]): void => {
    const nav = (w as { navigator?: { serviceWorker?: { addEventListener?: (t: string, f: (ev: MessageEvent) => void) => void } } }).navigator;
    const ns = nav && nav.serviceWorker;
    const h = updateNoticeHandler(w);
    if (ns && typeof ns.addEventListener === "function") ns.addEventListener("message", h);
    for (const ev of replay ?? []) {
      try {
        h(ev as MessageEvent);
      } catch {
        /* one bad replayed event must not block the rest */
      }
    }
  },
  pageerr: (replay?: unknown[]): void => {
    const h = pageErrHandler();
    const add = (w as unknown as { addEventListener?: (t: string, f: (ev: Event) => void) => void }).addEventListener;
    if (typeof add === "function") {
      add("error", h);
      add("unhandledrejection", h);
    }
    for (const ev of replay ?? []) {
      try {
        h(ev as Event);
      } catch {
        /* one bad replayed event must not block the rest */
      }
    }
  },
};
