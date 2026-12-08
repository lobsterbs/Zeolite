

import { acceptLanguageValue } from "./origin";
import { siteUaFor } from "./rules";
import { cookieHeaderFor } from "./cookies";


export type WsHeaderPair = [string, string];

/** Fingerprint profile surface the handshake mirrors (Telluride). */
export interface WsIdentityProfile {
  matchUserAgent?: boolean;
  userAgent: string;
  languages: string[];
}

export interface WsIdentityOpts {
  
  profile?: WsIdentityProfile | null;
  
  uaFor?: (url: string) => string | null;
  /** SW-observed requester id for the matching per-window jar. */
  clientId?: string;
  
  cookieFor?: (url: string) => string | null;
}


export function wsTargetForLookups(targetUrl: string): string {
  try {
    const u = new URL(targetUrl);
    if (u.protocol === "ws:") return "http:" + targetUrl.slice("ws:".length);
    if (u.protocol === "wss:") return "https:" + targetUrl.slice("wss:".length);
  } catch {
    /* unparseable: callers validated the URL already; pass through */
  }
  return targetUrl;
}


export function wsIdentityHeaders(
  origin: string | null | undefined,
  targetUrl: string,
  opts?: WsIdentityOpts,
): WsHeaderPair[] {
  const out: WsHeaderPair[] = [];
  
  if (origin) {
    try {
      const o = new URL(origin);
      if (o.protocol === "https:" || o.protocol === "http:") {
        out.push(["origin", o.origin]);
      }
    } catch {
      /* malformed initiator origin: no Origin header */
    }
  }
  const lookupUrl = wsTargetForLookups(targetUrl);
  
  const profile = opts?.profile ?? null;
  if (profile) {
    const ua = profile.matchUserAgent === false ? globalThis.navigator?.userAgent : profile.userAgent;
    if (ua) out.push(["user-agent", ua]);
    out.push(["accept-language", acceptLanguageValue(profile.languages)]);
  } else {
    const uaFor = opts?.uaFor ?? siteUaFor;
    const ua = uaFor(lookupUrl);
    if (ua) out.push(["user-agent", ua]);
  }
  
  const cookie = opts?.cookieFor
    ? opts.cookieFor(lookupUrl)
    : cookieHeaderFor(lookupUrl, { clientId: opts?.clientId });
  if (cookie) out.push(["cookie", cookie]);
  return out;
}
