import { encodeDest } from "./codec";



export const HOSTILE = [
  "content-security-policy",
  "content-security-policy-report-only",
  "x-frame-options",
  "strict-transport-security",
  "cross-origin-opener-policy",
  "cross-origin-embedder-policy",
  "cross-origin-resource-policy",
  "permissions-policy",
  "set-cookie",
  "set-cookie2",
  
  "content-encoding",
  "content-length",
  
  "link",
  "content-location",
  "x-original-url",
  
  "clear-site-data",
  
  "report-to",
  "nel",
  "reporting-endpoints",
  
  "timing-allow-origin",
];

export function stripHostile(headers: Headers): Headers {
  const out = new Headers();
  for (const [k, v] of headers) {
    if (!HOSTILE.includes(k.toLowerCase())) out.set(k, v);
  }
  return out;
}


export function mapRefreshHeader(headers: Headers, dest: string): void {
  const refresh = headers.get("refresh");
  if (!refresh) return;
  
  const m = refresh.match(/url\s*=\s*/i);
  if (!m || m.index === undefined) return;
  let v = refresh.slice(m.index + m[0].length).trim();
  
  
  if (v.startsWith('"') || v.startsWith("'")) {
    const q = v[0]!;
    const end = v.indexOf(q, 1);
    v = end === -1 ? v.slice(1) : v.slice(1, end);
  } else {
    const semi = v.indexOf(";");
    if (semi !== -1) v = v.slice(0, semi).trim();
  }
  try {
    
    const full = new URL(v, dest);
    const hash = full.hash;
    full.hash = "";
    headers.set("refresh", refresh.slice(0, m.index) + "url=" + encodeDest(full.href) + hash);
  } catch {
    headers.delete("refresh");
  }
}


export function mapLocationHeader(headers: Headers, base: string): void {
  const loc = headers.get("location");
  if (!loc) return;
  try {
    const full = new URL(loc, base);
    const hash = full.hash;
    full.hash = "";
    headers.set("location", encodeDest(full.href) + hash);
  } catch {
    /* unreachable/relative Location: leave as-is */
  }
}



export function charsetFromHeader(contentType: string): string | null {
  const m = /charset\s*=\s*"?([A-Za-z0-9:_-]+)"?/i.exec(contentType);
  return m ? m[1] : null;
}

const BOMS: Array<[number[], string]> = [
  [[0xef, 0xbb, 0xbf], "utf-8"],
  [[0xfe, 0xff], "utf-16be"],
  [[0xff, 0xfe], "utf-16le"],
];

function latin1(head: Uint8Array, max: number): string {
  let s = "";
  for (let i = 0; i < head.length && i < max; i++) s += String.fromCharCode(head[i]);
  return s;
}

/** The TextDecoder label a rewritable body decodes with. */
export function resolveCharset(contentType: string, head: Uint8Array | null, html: boolean): string {
  const fromHeader = charsetFromHeader(contentType);
  
  if (head && head.length >= 2) {
    for (const [bom, label] of BOMS) {
      if (bom.every((b, i) => head[i] === b)) return label;
    }
  }
  if (fromHeader) return fromHeader;
  if (head) {
    const s = latin1(head, 1024);
    if (html) {
      const m = /<meta[^>]*charset\s*=\s*["']?\s*([A-Za-z0-9:_-]+)/i.exec(s);
      if (m) return m[1];
    } else {
      const m = /^\s*@charset\s+"([^"]+)"/i.exec(s);
      if (m) return m[1];
    }
  }
  return html ? "windows-1252" : "utf-8";
}


export function makeDecoder(label: string): TextDecoder {
  try {
    return new TextDecoder(label);
  } catch {
    return new TextDecoder();
  }
}


export function decodeBody(buf: ArrayBuffer, contentType: string): string {
  return makeDecoder(resolveCharset(contentType, new Uint8Array(buf), false)).decode(buf);
}


export function utf8ContentType(contentType: string): string {
  const ct = contentType.trim();
  if (!ct) return "text/html; charset=utf-8";
  if (/charset\s*=/i.test(ct)) return ct.replace(/charset\s*=\s*[^;]*/i, "charset=utf-8");
  return ct + "; charset=utf-8";
}
