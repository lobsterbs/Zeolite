import { swc } from "./siteid";


export function applyPageErrors(w: Pick<Window, "addEventListener">): void {
  let n = 0;
  const f = (k: string, m: unknown, at: string, st: unknown): void => {
    if (n++ < 30) swc()?.postMessage({ type: "zl:pageError", k, m: String(m), at, st: String(st) });
  };
  w.addEventListener("error", (e) => e.message && f("error", e.message, e.filename + ":" + e.lineno + ":" + e.colno, e.error && e.error.stack));
  w.addEventListener("unhandledrejection", (e) => f("rejection", (e.reason && e.reason.message) || e.reason, "", e.reason && e.reason.stack));
}
