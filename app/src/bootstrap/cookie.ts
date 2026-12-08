

import { swc } from "./siteid";


export function deletionShaped(v: string): boolean {
  let maxAge: number | null = null;
  let expires: number | null = null;
  for (const part of v.split(";").slice(1)) {
    const i = part.indexOf("=");
    const key = (i < 0 ? part : part.slice(0, i)).trim().toLowerCase();
    const val = i < 0 ? "" : part.slice(i + 1).trim();
    if (key === "max-age" && /^-?[0-9]+$/.test(val)) maxAge = Number(val);
    else if (key === "expires") {
      const t = Date.parse(val);
      if (!Number.isNaN(t)) expires = t;
    }
  }
  if (maxAge !== null && maxAge <= 0) return true;
  return expires !== null && expires <= Date.now();
}

export function applyCookie(site: string, doc: Document = document): void {
/* ---- document.cookie (virtual, per-origin) ------------------------ */


{
 const ctl = swc();
 if (ctl && site) {
 let cur = "";
 
 let lastAsk = 0;
 
 const ch = new MessageChannel();
 ch.port1.onmessage = (ev) => {
 const d = ev.data as { cookie?: string };
 if (typeof d.cookie === "string") cur = d.cookie;
 };
 ctl.postMessage({ type: "zl:docCookie" }, [ch.port2]);
 const sy = (set?: string) => ch.port1.postMessage({ set });
 try {
 
 Object.defineProperty(doc, "cookie", {
 configurable: true,
 get: () => {
 const now = Date.now();
 if (now - lastAsk > 50) {
 lastAsk = now;
 sy();
 }
 return cur;
 },
 set: (v: string) => {
 const pair = v.split(";")[0];
 const eq = pair.indexOf("=");
 const name = (eq > 0 ? pair.slice(0, eq) : pair).trim();
 if (!name) return;
 const val = eq > 0 ? pair.slice(eq + 1).trim() : "";
 const keep = (cur ? cur.split("; ") : []).filter(
 (p) => p.slice(0, p.indexOf("=")) !== name,
 );
 
 if (!deletionShaped(v)) keep.push(name + "=" + val);
 cur = keep.join("; ");
 sy(v);
 },
 });
 sy();
 } catch { /* non-configurable: cookie stays native */ }
 }
}


}
