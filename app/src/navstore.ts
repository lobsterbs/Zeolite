/* Nav-handle store (#731, #714 run-25 conviction, #728 residual).
   The committed URL of a proxied navigation is the CLEAN real
   path+query; the origin-only MAC handle token must live somewhere the
   page cannot read. A cookie is not an option: Chromium never exposes
   the Cookie header to a service-worker fetch handler (verified on this
   machine: event.request.headers.get("cookie") is null on navigations
   even after an HttpOnly Set-Cookie from the network), and an
   SW-synthesized Set-Cookie is ignored outright. So the SW keeps the
   token itself: an in-memory map for the live worker lifetime plus an
   IndexedDB write-through so a clean-URL reload still resolves after a
   worker restart. Keys are client-scoped (clientId + committed
   path+search) because the same tail on the engine origin can name
   different target sites in different tabs. Reads are MAC-verified by
   the caller (codec.decodeCommittedHandle / decodeNavHandle), so a page
   that can open this same-origin DB cannot forge an entry; the worst it
   can do is replay a token it could already read off its own committed
   URL under the old query transport. Records outlive their TTL on
   purpose: the expired-but-MAC-valid recovery (#633/#385) re-mints on
   reload. Records older than 7 days are pruned at hydration. */

export interface NavRec {
  token: string;
  /** Absolute expiry of the minted token (ms epoch). */
  exp: number;
  root?: string;
  /** When the record was written (ms epoch), for pruning. */
  at: number;
}

const PRUNE_AFTER_MS = 7 * 24 * 3600 * 1000;

const mem = new Map<string, NavRec>();

let dbP: Promise<IDBDatabase> | null = null;

function db(): Promise<IDBDatabase> {
  if (dbP) return dbP;
  dbP = new Promise((resolve, reject) => {
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open("zl-nav", 1);
    } catch (err) {
      reject(err);
      return;
    }
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains("k")) d.createObjectStore("k");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("zl-nav open failed"));
  });
  return dbP;
}

function key(clientId: string, u: URL): string {
  return clientId + "|" + u.pathname + u.search;
}

/** Sync map read. Misses fall through to navGet (IndexedDB) at the async
   route-computation seam. */
export function navGetSync(clientId: string, u: URL): NavRec | null {
  return mem.get(key(clientId, u)) ?? null;
}

/** Async read: memory first, then IndexedDB (worker restarted since the
   mint). */
export async function navGet(clientId: string, u: URL): Promise<NavRec | null> {
  const k = key(clientId, u);
  const hit = mem.get(k);
  if (hit) return hit;
  if (typeof indexedDB === "undefined") return null;
  try {
    const d = await db();
    const rec = await new Promise<NavRec | null>((resolve, reject) => {
      const tx = d.transaction("k", "readonly");
      const rq = tx.objectStore("k").get(k);
      rq.onsuccess = () => resolve((rq.result as NavRec | undefined) ?? null);
      rq.onerror = () => reject(rq.error ?? new Error("zl-nav get failed"));
    });
    if (rec) mem.set(k, rec);
    return rec;
  } catch {
    return null;
  }
}

/** Record a minted handle for a clean committed URL. Write-through to
   IndexedDB is fire-and-forget; the memory copy serves the redirect
   hop that immediately follows. */
export function navPut(clientId: string, u: URL, rec: NavRec): void {
  const k = key(clientId, u);
  mem.set(k, rec);
  if (typeof indexedDB === "undefined") return;
  void db()
    .then(
      (d) =>
        new Promise<void>((resolve, reject) => {
          const tx = d.transaction("k", "readwrite");
          tx.objectStore("k").put(rec, k);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error ?? new Error("zl-nav put failed"));
          tx.onabort = () => reject(tx.error ?? new Error("zl-nav put aborted"));
        }),
    )
    .catch(() => {
      /* persistence is best-effort; the live worker still serves */
    });
}

/** Hydrate the memory map after worker activation. Prunes records older
   than PRUNE_AFTER_MS. Best-effort: a missing DB just leaves the map
   empty and the next mint re-populates it. */
export async function navHydrate(): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  try {
    const d = await db();
    const all = await new Promise<[string, NavRec][]>((resolve, reject) => {
      const tx = d.transaction("k", "readonly");
      const rq = tx.objectStore("k").openCursor();
      const out: [string, NavRec][] = [];
      rq.onsuccess = () => {
        const c = rq.result;
        if (!c) { resolve(out); return; }
        out.push([c.key as string, c.value as NavRec]);
        c.continue();
      };
      rq.onerror = () => reject(rq.error ?? new Error("zl-nav cursor failed"));
    });
    const now = Date.now();
    const stale: string[] = [];
    for (const [k, rec] of all) {
      if (!rec || typeof rec.token !== "string" || now - (rec.at || 0) > PRUNE_AFTER_MS) {
        stale.push(k);
        continue;
      }
      mem.set(k, rec);
    }
    if (stale.length > 0) {
      await new Promise<void>((resolve) => {
        const tx = d.transaction("k", "readwrite");
        for (const k of stale) tx.objectStore("k").delete(k);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      });
    }
  } catch {
    /* hydration is best-effort */
  }
}

/** Test hook: drop the memory map between unit tests. */
export function navStoreReset(): void {
  mem.clear();
}
