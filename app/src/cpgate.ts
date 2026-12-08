

import { isEnginePath, NAVH, queryHandleToken } from "./codec";
import { NAV } from "./bootstrap/navguard";

import { CS_ROUTE, EXT_ROUTE } from "./extensions/serve";


export const PAGE_MESSAGES: ReadonlySet<string> = new Set([
  "zl:mint",
  
  "zl:navRecord",
  
  "zl:pageError",
  
  "zl:shimError",
  "zl:docCookie",
  "zl:wsOpen",
  "zl:ext",
  "zl:ping",
  
  "zl:navLoopBypass",

  
  "zl:getVirtualOrigin",
  
  "zl:getEmbedder",
  
  "zl:decodeRoutes",
  
  "zl:guestRegister",
  "zl:guestUnregister",
  
  "zl:spa404",
  
  "zl:cosmeticTokens",
  
  "zl:dlIntent",
  /* #821: pages ask for on-demand shim payloads. */
  "zl:wantLazy",
]);


export function senderIsProxiedPath(pathname: string, search?: string): boolean {
  return (
    isEnginePath(pathname) ||
    pathname.startsWith(NAVH) ||
    pathname.startsWith(NAV) ||
    pathname.startsWith(EXT_ROUTE) ||
    pathname.startsWith(CS_ROUTE) ||
    
    (search !== undefined && queryHandleToken(search) !== null)
  );
}



const HOST_PATHS = new Set([
  "/",
  "/index.html",
  "/devtools.html",
  
  "/zlsw-register",
  
  "/guest-host.html",
  
  "/zlsw/devtools.html",
]);


export function senderIsHostPage(url: string, origin: string): boolean {
  let u: URL;
  try {
    u = new URL(url, origin);
  } catch {
    return false;
  }
  if (u.origin !== origin) return false;
  
  if (queryHandleToken(u.search) !== null) return false;
  return HOST_PATHS.has(u.pathname);
}


const proxiedClients = new Set<string>();

export function markProxiedClient(id: string | undefined | null): void {
  if (typeof id === "string" && id !== "") proxiedClients.add(id);
}

export function isProxiedClientId(id: string | undefined | null): boolean {
  return typeof id === "string" && proxiedClients.has(id);
}
