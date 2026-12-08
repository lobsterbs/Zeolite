

import { decodeClientUrl, recoverPath, unwrapDest } from "./codec";
import { chromeFullVersionOf, clientHintsForUa, formatUaBrands, type UaIdentity } from "./useragent";

export interface VirtualOriginHeaders {
  /** Origin value to send; absent = send none. */
  origin?: string;
  
  secFetchSite?: "same-origin" | "same-site" | "cross-site";
}


function sameSite(a: string, b: string): boolean {
  
  a = a.endsWith(".") ? a.slice(0, -1) : a;
  b = b.endsWith(".") ? b.slice(0, -1) : b;
  if (a === b) return true;
  return a.endsWith("." + b) || b.endsWith("." + a);
}


function engineOriginOf(): string {
  try {
    const g = globalThis as unknown as { location?: { origin?: string } };
    const o = g.location && g.location.origin;
    return typeof o === "string" ? o : "";
  } catch {
    return "";
  }
}


export function virtualOriginHeaders(
  initiator: string | null | undefined,
  target: string,
  method: string,
  mode: string,
  engineOrigin: string = engineOriginOf(),
): VirtualOriginHeaders {
  if (!initiator) return {};
  let ti: URL;
  let ii: URL;
  try {
    ti = new URL(target);
    ii = new URL(initiator);
  } catch {
    return {};
  }
  if ((ti.protocol !== "https:" && ti.protocol !== "http:") || (ii.protocol !== "https:" && ii.protocol !== "http:")) {
    return {};
  }
  
  let voOrigin = ii.origin;
  if (engineOrigin !== "" && ii.origin === engineOrigin) {
    const dec = unwrapDest(decodeClientUrl(ii) ?? recoverPath(ii.pathname) ?? "");
    let du: URL | null = null;
    try {
      du = dec !== "" ? new URL(dec) : null;
    } catch {
      du = null;
    }
    voOrigin = du !== null && (du.protocol === "https:" || du.protocol === "http:") ? du.origin : ti.origin;
  }
  const out: VirtualOriginHeaders = {};
  
  const sendOrigin = (method !== "GET" && method !== "HEAD") || mode === "cors";
  if (sendOrigin) out.origin = voOrigin;
  out.secFetchSite =
    voOrigin === ti.origin
      ? "same-origin"
      : sameSite(new URL(voOrigin).hostname, ti.hostname)
        ? "same-site"
        : "cross-site";
  return out;
}


export function senderVirtualOrigin(
  clientUrl: string | null | undefined,
  engineOrigin: string,
): string | null {
  if (!clientUrl) return null;
  let cu: URL;
  try {
    cu = new URL(clientUrl, engineOrigin);
  } catch {
    return null;
  }
  if (cu.origin !== engineOrigin) return null;
  
  
  const raw = decodeClientUrl(cu) ?? recoverPath(cu.pathname);
  if (!raw) return null;
  const dest = unwrapDest(raw);
  let du: URL;
  try {
    du = new URL(dest);
  } catch {
    return null;
  }
  if (du.protocol !== "https:" && du.protocol !== "http:") return null;
  return du.origin;
}


export function virtualRefererFallback(initiator: string | null | undefined): string | null {
  if (!initiator) return null;
  let ii: URL;
  try {
    ii = new URL(initiator);
  } catch {
    return null;
  }
  if (ii.protocol !== "https:" && ii.protocol !== "http:") return null;
  return ii.origin + "/";
}


export interface SecFetchHeaderSet {
  site?: "same-origin" | "same-site" | "cross-site" | "none";
  mode?: string;
  dest?: string;
  user?: "?1";
  upgradeInsecureRequests?: true;
}

export function secFetchHeaders(
  initiator: string | null | undefined,
  target: string,
  method: string,
  mode: string,
  destination: string,
  mainSurface = false,
): SecFetchHeaderSet {
  const vo = virtualOriginHeaders(initiator, target, method, mode);
  const dest = destination ? destination.toLowerCase() : "empty";
  if (mode === "navigate") {
    
    if (!vo.secFetchSite) {
      return {
        site: "none",
        mode: "navigate",
        dest: "document",
        user: "?1",
        upgradeInsecureRequests: true,
      };
    }
    
    if (mainSurface) {
      return {
        site: vo.secFetchSite,
        mode: "navigate",
        dest: "document",
        upgradeInsecureRequests: true,
      };
    }
    
    return {
      site: vo.secFetchSite,
      mode: "navigate",
      dest: dest === "empty" ? "document" : dest,
      upgradeInsecureRequests: true,
    };
  }
  
  return { site: vo.secFetchSite, mode, dest };
}



export const PROXY_INJECTED_HEADERS = [
  "x-forwarded-for",
  "x-forwarded-proto",
  "x-forwarded-host",
  "x-forwarded-port",
  "x-forwarded-server",
  "x-forwarded-cluster",
  "x-real-ip",
];


function runtimeFullVersionHint(): string | null {
  try {
    const ua = (globalThis as { navigator?: { userAgent?: string } }).navigator?.userAgent;
    return ua ? chromeFullVersionOf(ua) : null;
  } catch {
    return null;
  }
}


function chUaHeaderValues(data: UaIdentity): Record<string, string | undefined> {
  return {
    "sec-ch-ua": formatUaBrands(data.brands),
    "sec-ch-ua-mobile": data.mobile ? "?1" : "?0",
    "sec-ch-ua-platform": data.platform ? JSON.stringify(data.platform) : undefined,
    "sec-ch-ua-full-version": data.uaFullVersion === undefined ? undefined : JSON.stringify(data.uaFullVersion),
    "sec-ch-ua-full-version-list": data.fullVersionList ? formatUaBrands(data.fullVersionList) : undefined,
    "sec-ch-ua-arch": data.architecture === undefined ? undefined : JSON.stringify(data.architecture),
    "sec-ch-ua-bitness": data.bitness === undefined ? undefined : JSON.stringify(data.bitness),
    "sec-ch-ua-platform-version": data.platformVersion === undefined ? undefined : JSON.stringify(data.platformVersion),
    "sec-ch-ua-model": data.model === undefined ? undefined : JSON.stringify(data.model),
    "sec-ch-ua-wow64": data.wow64 === undefined ? undefined : data.wow64 ? "?1" : "?0",
  };
}


const LOW_ENTROPY_CH_UA = new Set(["sec-ch-ua", "sec-ch-ua-mobile", "sec-ch-ua-platform"]);

export function applyChUa(headers: Headers, userAgent: string, preserveNativeHighEntropy = false): void {
  
  if (preserveNativeHighEntropy) return;
  const requested = new Set<string>();
  for (const key of [...headers.keys()]) {
    if (key.startsWith("sec-ch-ua")) {
      requested.add(key); headers.delete(key);
    }
  }
  const data = clientHintsForUa(userAgent, runtimeFullVersionHint());
  if (!data) return;
  
  const values = chUaHeaderValues(data);
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && (requested.has(key) || LOW_ENTROPY_CH_UA.has(key))) headers.set(key, value);
  }
}


const acceptChHosts = new Map<string, Set<string>>();

function hostOfUrl(dest: string): string | null {
  try {
    return new URL(dest).hostname || null;
  } catch {
    return null;
  }
}


export function noteUpstreamAcceptCh(dest: string, headers: Headers): void {
  const acceptCh = headers.get("accept-ch");
  if (!acceptCh) return;
  const host = hostOfUrl(dest);
  if (!host) return;
  let hints = acceptChHosts.get(host);
  if (!hints) {
    hints = new Set<string>();
    acceptChHosts.set(host, hints);
  }
  for (const name of acceptCh.split(",")) {
    const n = name.trim().toLowerCase();
    if (n.startsWith("sec-ch-ua")) hints.add(n);
  }
}


export function acceptChHintsFor(dest: string): string[] {
  const host = hostOfUrl(dest);
  if (!host) return [];
  for (const [site, hints] of acceptChHosts) {
    if (host === site || host.endsWith("." + site)) return [...hints];
  }
  return [];
}


export function applyGlifFlowHeader(headers: Headers, target: string): void {
  try {
    const u = new URL(target);
    if (u.host === "accounts.google.com" && u.pathname.includes("/data/batchexecute") && !headers.has("x-goog-ext-278367001-jspb")) {
      headers.set("x-goog-ext-278367001-jspb", '["GlifWebSignIn"]');
    }
  } catch {}
}


const CH_UA_DATA_KEY: Record<string, string> = {
  "sec-ch-ua": "brands",
  "sec-ch-ua-mobile": "mobile",
  "sec-ch-ua-platform": "platform",
  "sec-ch-ua-arch": "architecture",
  "sec-ch-ua-bitness": "bitness",
  "sec-ch-ua-full-version": "fullVersion",
  "sec-ch-ua-full-version-list": "fullVersionList",
  "sec-ch-ua-model": "model",
  "sec-ch-ua-platform-version": "platformVersion",
  "sec-ch-ua-wow64": "wow64",
  "sec-ch-ua-form-factors": "formFactors",
};


function physicalChValue(header: string, value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (header === "sec-ch-ua" || header === "sec-ch-ua-full-version-list") {
    return Array.isArray(value) ? formatUaBrands(value as { brand: string; version: string }[]) : undefined;
  }
  if (header === "sec-ch-ua-mobile" || header === "sec-ch-ua-wow64") return value ? "?1" : "?0";
  
  if (header === "sec-ch-ua-form-factors" && Array.isArray(value)) {
    return value.length === 1 ? JSON.stringify(value[0]) : JSON.stringify(value);
  }
  return JSON.stringify(value);
}

/* Test seam: the physical userAgentData read, injectable. */
export type HighEntropyReader = (hints: string[]) => Promise<Record<string, unknown>>;

function nativeHighEntropyReader(): HighEntropyReader | null {
  try {
    const uad = (globalThis as { navigator?: { userAgentData?: { getHighEntropyValues?: (hints: string[]) => Promise<Record<string, unknown>> } } }).navigator?.userAgentData;
    if (uad && typeof uad.getHighEntropyValues === "function") return (hints) => uad.getHighEntropyValues!(hints);
    return null;
  } catch {
    return null;
  }
}


export async function applyAcceptedChUa(
  headers: Headers,
  target: string,
  wireUa: string,
  nativeIdentity: boolean,
  reader?: HighEntropyReader,
): Promise<void> {
  const hints = acceptChHintsFor(target);
  if (!hints.length) return;
  const missing = hints.filter((h) => !headers.has(h));
  if (!missing.length) return;
  if (nativeIdentity) {
    const read = reader ?? nativeHighEntropyReader();
    if (read) {
      try {
        const keys = [...new Set(missing.map((h) => CH_UA_DATA_KEY[h]).filter((k) => k !== undefined))];
        const values = await read(keys);
        for (const header of missing) {
          const key = CH_UA_DATA_KEY[header];
          if (!key) continue;
          const value = physicalChValue(header, values[key]);
          if (value !== undefined) headers.set(header, value);
        }
        return;
      } catch {
        
      }
    }
  }
  
  const data = clientHintsForUa(wireUa, runtimeFullVersionHint());
  if (!data) return;
  const values = chUaHeaderValues(data);
  for (const header of missing) {
    const value = values[header];
    if (value !== undefined) headers.set(header, value);
  }
}


const CHROME_NAV_ACCEPT =
  "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7";

export function navigationAccept(userAgent: string): string | null {
  const m = /(?:Chrome|Chromium)\/(\d+)/.exec(userAgent);
  if (!m) return null;
  const major = parseInt(m[1], 10);
  if (!Number.isFinite(major)) return null;
  return major >= 155
    ? CHROME_NAV_ACCEPT.replace("image/avif", "image/jxl,image/avif")
    : CHROME_NAV_ACCEPT;
}


export function acceptLanguageValue(languages: string[]): string {
  return languages
    .map((l, i) => (i === 0 ? l : l + ";q=" + Math.max(0.1, 1 - 0.1 * i).toFixed(1)))
    .join(",");
}
