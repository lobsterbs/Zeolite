
import { NativeURL } from "./anchorshim";

export function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}


export function pageOrigin(dest: string): string {
  try {
    return new NativeURL(dest).origin;
  } catch {
    return "";
  }
}


export function swc(): ServiceWorker | undefined {
  
  const held = (globalThis as unknown as { __zlSwCtl?: ServiceWorker }).__zlSwCtl;
  if (held) return held;
  const sw = (navigator as { serviceWorker?: { controller?: ServiceWorker } })
    .serviceWorker;
  return sw && sw.controller;
}




export function hideInitMark(w: object): void {
  const m = (w as { __ZL?: unknown }).__ZL;
  if (!m || typeof m !== "object") return;
  try {
    Object.defineProperty(w, "__ZL", { value: m, writable: true, configurable: true, enumerable: false });
  } catch {
    /* read-only window: the mark stays enumerable (documented) */
  }
}
