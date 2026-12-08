

import type { ExtensionRecord } from "./types";


export function sha1Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const len = bytes.length;
  
  const blocks = ((len + 8) >> 6) + 1;
  const data = new Uint8Array(blocks * 64);
  data.set(bytes);
  data[len] = 0x80;
  const dv = new DataView(data.buffer);
  const bitLen = len * 8;
  dv.setUint32(data.length - 8, Math.floor(bitLen / 4294967296));
  dv.setUint32(data.length - 4, bitLen >>> 0);
  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;
  const w = new Uint32Array(80);
  for (let off = 0; off < data.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4);
    for (let i = 16; i < 80; i++) {
      const x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
      w[i] = (x << 1) | (x >>> 31);
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    for (let i = 0; i < 80; i++) {
      let f: number;
      let k: number;
      if (i < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const t = (((a << 5) | (a >>> 27)) + (f + e + k + w[i])) >>> 0;
      e = d;
      d = c;
      c = (b << 30) | (b >>> 2);
      b = a;
      a = t;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }
  const hex = (n: number): string => n.toString(16).padStart(8, "0");
  return hex(h0) + hex(h1) + hex(h2) + hex(h3) + hex(h4);
}


const REDIRECT_DOMAIN = "extensions.allizom.org";


export function redirectUrlFor(extensionId: string, path?: string): string {
  const url = new URL("https://" + sha1Hex(extensionId) + "." + REDIRECT_DOMAIN + "/");
  url.pathname = typeof path === "string" ? path : "";
  return url.href;
}


export function identityNs(ext: ExtensionRecord): Record<string, unknown> {
  return {
    
    getRedirectURL: (path?: string): string => redirectUrlFor(ext.id, path),
  };
}
