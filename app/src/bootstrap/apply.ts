import { swc } from "./siteid";

/* #825: the bootstrap installs each shim independently. One throw must
   not abort the rest and leave a half-shimmed page: the shim is skipped,
   the failure posts zl:shimError to the worker (a DIAG row names the
   shim), and a console.warn fallback keeps it visible even with no
   worker channel. Never silent, never fatal. */
export function runShim<T>(n: string, f: (...a: any[]) => T, ...a: any[]): T | undefined {
  try {
    return f(...a);
  } catch (e) {
    try {
      swc()?.postMessage({ type: "zl:shimError", n, m: String(e) });
    } catch {
      /* no worker channel */
    }
    console.warn("[zl] shim install failed: " + n, e);
    return undefined;
  }
}
