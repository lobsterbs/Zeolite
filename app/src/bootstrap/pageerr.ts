import { swc } from "./siteid";


export function pageErrHandler(): (ev: Event) => void {
  let n = 0;
  const f = (k: string, m: unknown, at: string, st: unknown): void => {
    if (n++ < 30) swc()?.postMessage({ type: "zl:pageError", k, m: String(m), at, st: String(st) });
  };
  return (ev: Event): void => {
    if (ev.type === "error") {
      const e = ev as ErrorEvent;
      if (e.message) f("error", e.message, e.filename + ":" + e.lineno + ":" + e.colno, e.error && e.error.stack);
    } else if (ev.type === "unhandledrejection") {
      const e = ev as PromiseRejectionEvent;
      f("rejection", (e.reason && e.reason.message) || e.reason, "", e.reason && e.reason.stack);
    }
  };
}

export function applyPageErrors(w: Pick<Window, "addEventListener">): void {
  const h = pageErrHandler();
  w.addEventListener("error", h);
  w.addEventListener("unhandledrejection", h);
}
