import { swc } from "./siteid";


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
