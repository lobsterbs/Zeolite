

import { decodePath, isOpaqueUrl } from "./codec";

export type ForeignPolicy = "passthrough" | "preflight" | "route";


export function classifyForeign(input: {
  /** The request URL (foreign http(s)). */
  requestUrl: string;
  /** The SW's own origin. */
  engineOrigin: string;
  /** Request method. */
  method: string;
  /** access-control-request-method present (a CORS preflight). */
  preflight: boolean;
  
  clientUrl?: string;
  
  hasContext?: boolean;
}): ForeignPolicy {
  let u: URL;
  try {
    u = new URL(input.requestUrl);
  } catch {
    return "passthrough"; // unparseable: never engine work
  }
  
  if (isOpaqueUrl(u) || u.origin === input.engineOrigin) return "passthrough";
  if (!input.clientUrl && !input.hasContext) return "passthrough"; // unknown client: host traffic
  let proxied = !!input.hasContext;
  if (!proxied && input.clientUrl) {
    try {
      proxied = decodePath(new URL(input.clientUrl, input.engineOrigin).pathname) !== null;
    } catch {
      /* client URL unparseable against the engine origin */
    }
  }
  if (!proxied) return "passthrough"; // host-app page: its traffic is its own
  if (input.preflight && input.method === "OPTIONS") return "preflight";
  return "route";
}


export function preflightHeaders(input: {
  /** access-control-request-method (the method the page wants). */
  requestMethod: string | null;
  /** access-control-request-headers (the header list the page wants). */
  requestHeaders: string | null;
  /** The request's credentials mode. */
  credentials: RequestCredentials;
  
  engineOrigin: string;
}): Record<string, string> {
  const h: Record<string, string> = {
    "access-control-allow-origin": input.engineOrigin,
    "access-control-allow-methods": input.requestMethod || "GET",
    "access-control-max-age": "86400",
  };
  if (input.requestHeaders) h["access-control-allow-headers"] = input.requestHeaders;
  if (input.credentials === "include") h["access-control-allow-credentials"] = "true";
  return h;
}
