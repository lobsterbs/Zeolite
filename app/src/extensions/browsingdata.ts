

import { jarClear, jarClearScope } from "../cookies";
import { siteToken } from "../pageload";
import { DOWNLOADS } from "./downloads";


export interface BrowsingDataOptions {
  since?: number;
  origins?: string[];
  excludeOrigins?: string[];
}

/** The data types Firefox's settings() reports. */
export interface BrowsingDataTypes {
  cache: boolean;
  cookies: boolean;
  downloads: boolean;
  formData: boolean;
  history: boolean;
  indexedDB: boolean;
  localStorage: boolean;
  passwords: boolean;
  pluginData: boolean;
  serviceWorkers: boolean;
}


let cacheDropper: (() => Promise<void>) | null = null;
export function setBrowsingDataCacheDropper(fn: (() => Promise<void>) | null): void {
  cacheDropper = fn;
}


let downloadClearer: ((filter: { origins?: string[]; since?: number }) => number) | null = null;
export function setBrowsingDataDownloadClear(
  fn: ((filter: { origins?: string[]; since?: number }) => number) | null,
): void {
  downloadClearer = fn;
}

let guestTerminator: (() => number) | null = null;
export function setBrowsingDataGuestTerminator(fn: (() => number) | null): void {
  guestTerminator = fn;
}

const UNREACHABLE_REASON =
  "zeolite: this browsingData type lives in a store the engine's worker cannot reach (page realms or host UI own it); nothing was cleared";

function isPlainOrigin(o: unknown): o is string {
  if (typeof o !== "string" || o.length === 0 || o.length > 512) return false;
  try {
    const u = new URL(o);
    return (u.protocol === "https:" || u.protocol === "http:") && u.pathname === "/" && !u.search && !u.hash;
  } catch {
    return false;
  }
}


export function keptOrigins(options: BrowsingDataOptions): string[] | null {
  const origins = options.origins ?? null;
  if (origins === null) {
    if (options.excludeOrigins) throw new TypeError("zeolite: excludeOrigins requires origins");
    return null;
  }
  if (!Array.isArray(origins)) throw new TypeError("zeolite: origins must be an array");
  const exclude = new Set(options.excludeOrigins ?? []);
  const kept: string[] = [];
  for (const o of origins) {
    if (!isPlainOrigin(o)) throw new TypeError("zeolite: origins entries must be http(s) origins");
    if (!exclude.has(o)) kept.push(o);
  }
  return kept;
}


export async function purgeAllCaches(): Promise<number> {
  const cs = (globalThis as { caches?: { keys(): Promise<string[]>; delete(n: string): Promise<boolean> } }).caches;
  if (!cs) throw new Error("zeolite: no CacheStorage in this context");
  const names = await cs.keys();
  await Promise.all(names.map((n) => cs.delete(n)));
  return names.length;
}

export const browsingDataSettings = (): { options: Record<string, never>; dataTypes: BrowsingDataTypes } => ({
  options: {},
  dataTypes: {
    cache: true,
    cookies: true,
    downloads: true,
    formData: false,
    
    history: true,
    
    indexedDB:
      typeof (globalThis as { indexedDB?: { databases?: unknown } }).indexedDB?.databases === "function",
    localStorage: false,
    passwords: false,
    pluginData: false,
    serviceWorkers: true,
  },
});

export async function browsingDataRemoveCache(_options: BrowsingDataOptions = {}): Promise<void> {
  await purgeAllCaches();
}

export async function browsingDataRemoveCookies(options: BrowsingDataOptions = {}): Promise<void> {
  const kept = keptOrigins(options);
  if (kept !== null) {
    for (const o of kept) {
      const r = jarClearScope(undefined, o);
      if (!r.ok) throw new Error("zeolite: browsingData.removeCookies refused an origin: " + r.error);
    }
  } else {
    jarClear();
  }
  
  if (cacheDropper) await cacheDropper();
}


export async function browsingDataRemoveDownloads(options: BrowsingDataOptions = {}): Promise<void> {
  if (!downloadClearer) {
    throw new Error("zeolite: no download registry attached to this engine; nothing was cleared");
  }
  const kept = keptOrigins(options);
  downloadClearer({ ...(kept === null ? {} : { origins: kept }), ...(typeof options.since === "number" ? { since: options.since } : {}) });
  
  DOWNLOADS.clearHistory({ since: options.since });
}


export async function browsingDataRemoveIndexedDB(options: BrowsingDataOptions = {}): Promise<void> {
  const idb = (
    globalThis as {
      indexedDB?: {
        databases?: () => Promise<Array<{ name?: string }>>;
        deleteDatabase(name: string): IDBOpenDBRequest;
      };
    }
  ).indexedDB;
  if (!idb || typeof idb.databases !== "function") {
    throw new Error("zeolite: indexedDB.databases() is not available in this context; nothing was cleared");
  }
  const kept = keptOrigins(options);
  const prefixes = kept === null ? null : kept.map((o) => "zl:" + siteToken(o) + ":");
  const names = (await idb.databases()).map((d) => d.name).filter((n): n is string => typeof n === "string");
  const targets = names.filter(
    (n) => n.startsWith("zl:") && (prefixes === null || prefixes.some((p) => n.startsWith(p))),
  );
  await Promise.all(
    targets.map(
      (n) =>
        new Promise<void>((resolve, reject) => {
          const req = idb.deleteDatabase(n);
          req.onsuccess = () => resolve();
          req.onerror = () => reject(req.error ?? new Error("zeolite: indexeddb delete failed for " + n));
          
          req.onblocked = () => resolve();
        }),
    ),
  );
}


export function browsingDataRemoveServiceWorkers(): Promise<void> {
  if (!guestTerminator) {
    return Promise.reject(
      new Error("zeolite: no guest kernel attached to this engine; nothing was cleared"),
    );
  }
  guestTerminator();
  return Promise.resolve();
}


export function browsingDataUnreachable(kind: string): () => Promise<never> {
  return async () => {
    throw new Error(UNREACHABLE_REASON + " (" + kind + ")");
  };
}
