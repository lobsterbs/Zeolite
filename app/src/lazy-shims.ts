import { pageErrHandler } from "./bootstrap/pageerr";
import { updateNoticeHandler } from "./bootstrap/update";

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
      }
    }
  },
};
