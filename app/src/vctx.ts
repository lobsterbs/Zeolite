

import { isEngineAsset } from "./codec";
import { senderIsHostPage } from "./cpgate";

export interface VirtualContext {
  /** Map key: the SW-assigned client id. */
  id: string;
  
  clientId: string;
  
  targetOrigin: string;
  
  currentUrl: string;
  
  clientKind?: "window" | "worker" | "sharedworker";
  
  mainSurface?: boolean;
  
  subframe?: boolean;
  
  browsingSurface?: boolean;
}


export const VCTX_CAP = 256;


export function establishContext(
  map: Map<string, VirtualContext>,
  clientId: string,
  target: string,
  kind: "window" | "worker" | "sharedworker" = "window",
  mainSurface = false,
  subframe = false,
  browsingSurface = false,
): VirtualContext | null {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const ctx: VirtualContext = {
    id: clientId,
    clientId,
    targetOrigin: u.origin,
    currentUrl: target,
    clientKind: kind,
    
    ...(mainSurface ? { mainSurface: true } : {}),
    /* #708 run 12: same stored-only-when-true fail-closed rule. */
    ...(subframe ? { subframe: true } : {}),
    /* #708 run 21: same stored-only-when-true fail-closed rule. */
    ...(browsingSurface ? { browsingSurface: true } : {}),
  };
  map.set(clientId, ctx);
  return ctx;
}


export function contextOf(
  map: Map<string, VirtualContext>,
  clientId: string | undefined,
): VirtualContext | undefined {
  return clientId ? map.get(clientId) : undefined;
}


export function resolveRelative(
  map: Map<string, VirtualContext>,
  clientId: string | undefined,
  path: string,
): string | null {
  const ctx = contextOf(map, clientId);
  if (!ctx) return null;
  try {
    return new URL(path, ctx.currentUrl).href;
  } catch {
    return null;
  }
}


export function unambiguousWindowContext(
  map: Map<string, VirtualContext>,
  ignoreSubframes = false,
): VirtualContext | undefined {
  const pass = (skipSubframes: boolean): VirtualContext | undefined => {
    let last: VirtualContext | undefined;
    let origin: string | undefined;
    for (const c of map.values()) {
      if (c.clientKind === "worker" || c.clientKind === "sharedworker") continue;
      
      if (skipSubframes && c.subframe && c.browsingSurface !== true) continue;
      if (last !== undefined && c.targetOrigin !== origin) return undefined;
      last = c;
      origin = c.targetOrigin;
    }
    return last;
  };
  const strict = pass(false);
  if (strict !== undefined || !ignoreSubframes) return strict;
  return pass(true);
}


export function capContexts(map: Map<string, VirtualContext>, max: number): void {
  if (max <= 0 || map.size <= max) return;
  for (const id of map.keys()) {
    if (map.size <= max) break;
    map.delete(id);
  }
}


export async function pruneDeadWindowContexts(
  map: Map<string, VirtualContext>,
  clients: { get(id: string): Promise<unknown> },
  budget: Promise<unknown>,
): Promise<void> {
  const dead: string[] = [];
  await Promise.all(
    [...map.keys()].map(async (id) => {
      try {
        const outcome = await Promise.race([
          clients.get(id).then(
            
            (c) => (c ? "alive" : "dead"),
            () => "unknown",
          ),
          budget.then(() => "unknown", () => "unknown"),
        ]);
        if (outcome === "dead") dead.push(id);
      } catch {
        /* never delete on a rejected lookup */
      }
    }),
  );
  for (const id of dead) map.delete(id);
}



export async function vouchesBrowsingSurface(
  map: Map<string, VirtualContext>,
  clients: { get(id: string): Promise<unknown> },
  budget: Promise<unknown>,
  rootClientId: string | undefined,
  initiatorId: string | undefined,
  engineOrigin: string,
): Promise<boolean> {
  
  if (initiatorId && map.get(initiatorId)?.browsingSurface === true) return true;
  if (!rootClientId) return false;
  let client: unknown;
  try {
    const lookup = await Promise.race([
      clients.get(rootClientId).then(
        (c) => ({ ok: true as const, c }),
        () => null,
      ),
      budget.then(() => null, () => null),
    ]);
    if (lookup === null) return false; /* budget spent: fail closed */
    client = lookup.c;
  } catch {
    return false;
  }
  
  if (!client) return true;
  
  const c = client as { type?: string; url?: string };
  if (c.type !== "window" || typeof c.url !== "string") return false;
  return senderIsHostPage(c.url, engineOrigin);
}


export function establishFromClientUrl(
  map: Map<string, VirtualContext>,
  clientId: string,
  clientUrl: string,
  decode: (u: URL) => string | null,
  mainSurface = false,
  subframe = false,
  browsingSurface = false,
): VirtualContext | null {
  let u: URL;
  try {
    u = new URL(clientUrl);
  } catch {
    return null;
  }
  const target = decode(u);
  if (!target) return null;
  
  
  
  return establishContext(map, clientId, target, "window", mainSurface, subframe, browsingSurface);
}

export function navRealmDest(
  map: Map<string, VirtualContext>,
  method: string,
  mode: string,
  destination: string,
  pathname: string,
  search: string,
): string | null {
  if (method !== "GET") return null;
  if (mode !== "navigate") return null;
  if (destination !== "iframe") return null;
  if (isEngineAsset(pathname) || pathname === "/guest-host.html") return null;
  
  const ctx = unambiguousWindowContext(map, true);
  if (!ctx || !ctx.currentUrl) return null;
  try {
    const dest = new URL(pathname + search, ctx.currentUrl).href;
    if (!/^https?:$/.test(new URL(dest).protocol)) return null;
    return dest;
  } catch {
    return null;
  }
}

