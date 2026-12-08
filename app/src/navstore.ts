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
   worker restart.

   Two key scopes:
   - client-scoped ("c:"+clientId+"|"+path+search): exact, used for
     in-tab requests and reloads (clientIds are stable across SW
     restarts). Always unambiguous.
   - global path ("p:"+path+search): serves contextless requests (a
     fresh tab / URL-bar load of a deep link has a new clientId and no
     virtual context yet). If two different target origins ever mint
     the same engine path, the global entry is marked ambiguous and
     contextless lookups fail closed (in-tab lookups still work).

   Reads are MAC-verified by the caller (codec.decodeCommittedHandle /
   decodeNavHandle), so a page that can open this same-origin DB cannot
   forge an entry. Records outlive their TTL on purpose: the
   expired-but-MAC-valid recovery (#633/#385) re-mints on reload.
   Records older than 7 days are pruned at hydration. */

export interface NavRec {
  token: string;
  /** Absolute expiry of the minted token (ms epoch). */
  exp: number;
  root?: string;
  /** Target origin the token names. */
  origin: string;
  /** When the record was written (ms epoch), for pruning. */
  at: number;
}

interface GlobalRec {
  rec: NavRec;
  ambiguous: boolean;
}

const PRUNE_AFTER_MS = 7 * 24 * 3600 * 1000;

const mem = new Map<string, NavRec | GlobalRec>();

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

function ckey(clientId: string, u: URL): string {
  return "c:" + clientId + "|" + u.pathname + u.search;
}
function pkey(u: URL): string {
  return "p:" + u.pathname + u.search;
}
/* #708: pathname scope (search-less). A committed path's record keys
   on the full path+search, but a prel whose parent is the bare
   pathname (the iframe-src guard emits no search, and sentinel
   frames send no referrer) cannot reconstruct it - the live
   21-39-18-821Z strand /v3/signin/identifier/__zl_prel__/%2F_%2Fbscframe
   missed both exact keys. navPut records the pathname scope too, with
   the same ambiguity rule as the global path scope. */
function ppkey(u: URL): string {
  return "pp:" + u.pathname;
}

function readRec(v: NavRec | GlobalRec | undefined): NavRec | null {
  if (!v) return null;
  if ("rec" in v) return v.ambiguous ? null : v.rec;
  return v;
}

/** Sync map read: client scope first, then the global path scope. */
export function navGetSync(clientId: string, u: URL): NavRec | null {
  const hit = readRec(mem.get(ckey(clientId, u)));
  if (hit) return hit;
  return readRec(mem.get(pkey(u)));
}

/** Async read: memory first, then IndexedDB (worker restarted since the
   mint). */
export async function navGet(clientId: string, u: URL): Promise<NavRec | null> {
  const hit = navGetSync(clientId, u);
  if (hit) return hit;
  if (typeof indexedDB === "undefined") return null;
  const ks = [ckey(clientId, u), pkey(u)];
  try {
    const d = await db();
    for (const k of ks) {
      const v = await new Promise<NavRec | GlobalRec | undefined>((resolve, reject) => {
        const tx = d.transaction("k", "readonly");
        const rq = tx.objectStore("k").get(k);
        rq.onsuccess = () => resolve(rq.result as NavRec | GlobalRec | undefined);
        rq.onerror = () => reject(rq.error ?? new Error("zl-nav get failed"));
      });
      if (v) mem.set(k, v);
      const rec = readRec(v);
      if (rec) return rec;
    }
    return null;
  } catch {
    return null;
  }
}

/** #708 pathname-scope read for the NAVP fallback: the committed search
    is unrecoverable from the strand, so the lookup keys the pathname
    alone. Same trust as every other read: the caller MAC-verifies the
    record's token. */
export async function navGetPath(u: URL): Promise<NavRec | null> {
  const k = ppkey(u);
  const hit = readRec(mem.get(k));
  if (hit) return hit;
  if (typeof indexedDB === "undefined") return null;
  try {
    const d = await db();
    const v = await new Promise<NavRec | GlobalRec | undefined>((resolve, reject) => {
      const tx = d.transaction("k", "readonly");
      const rq = tx.objectStore("k").get(k);
      rq.onsuccess = () => resolve(rq.result as NavRec | GlobalRec | undefined);
      rq.onerror = () => reject(rq.error ?? new Error("zl-nav get failed"));
    });
    if (v) mem.set(k, v);
    return readRec(v);
  } catch {
    return null;
  }
}

/** Record a minted handle for a clean committed URL. The memory copy is
   written synchronously and stays the primary serve path; the IndexedDB
   write-through is returned as a promise that resolves on commit (or on
   best-effort failure) and NEVER rejects. #827: the mint+302 hop
   awaits it, so a worker restart right after the mint still resolves the
   clean-URL reload from IDB. */
export function navPut(clientId: string, u: URL, rec: NavRec): Promise<void> {
  const ck = ckey(clientId, u);
  const pk = pkey(u);
  mem.set(ck, rec);
  const prev = mem.get(pk);
  let g: GlobalRec;
  if (prev && "rec" in prev) {
    g = { rec: prev.rec, ambiguous: prev.ambiguous || prev.rec.origin !== rec.origin };
    if (!prev.ambiguous && prev.rec.origin === rec.origin) g.rec = rec;
  } else if (prev) {
    g = { rec, ambiguous: prev.origin !== rec.origin };
  } else {
    g = { rec, ambiguous: false };
  }
  mem.set(pk, g);
  /* #708: the pathname scope, same ambiguity merge as the global path
     key - two origins committing the same pathname mark it ambiguous
     and every contextless read fails closed. */
  const ppk = ppkey(u);
  const ppPrev = mem.get(ppk);
  let ppg: GlobalRec;
  if (ppPrev && "rec" in ppPrev) {
    ppg = { rec: ppPrev.rec, ambiguous: ppPrev.ambiguous || ppPrev.rec.origin !== rec.origin };
    if (!ppPrev.ambiguous && ppPrev.rec.origin === rec.origin) ppg.rec = rec;
  } else if (ppPrev) {
    ppg = { rec, ambiguous: ppPrev.origin !== rec.origin };
  } else {
    ppg = { rec, ambiguous: false };
  }
  mem.set(ppk, ppg);
  if (typeof indexedDB === "undefined") return Promise.resolve();
  return db()
    .then(
      (d) =>
        new Promise<void>((resolve) => {
          const tx = d.transaction("k", "readwrite");
          tx.objectStore("k").put(rec, ck);
          tx.objectStore("k").put(g, pk);
          tx.objectStore("k").put(ppg, ppk);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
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
    const all = await new Promise<[string, NavRec | GlobalRec][]>((resolve, reject) => {
      const tx = d.transaction("k", "readonly");
      const rq = tx.objectStore("k").openCursor();
      const out: [string, NavRec | GlobalRec][] = [];
      rq.onsuccess = () => {
        const c = rq.result;
        if (!c) { resolve(out); return; }
        out.push([c.key as string, c.value as NavRec | GlobalRec]);
        c.continue();
      };
      rq.onerror = () => reject(rq.error ?? new Error("zl-nav cursor failed"));
    });
    const now = Date.now();
    const stale: string[] = [];
    for (const [k, v] of all) {
      const rec = "rec" in (v as GlobalRec) ? (v as GlobalRec).rec : (v as NavRec);
      if (!rec || typeof rec.token !== "string" || now - (rec.at || 0) > PRUNE_AFTER_MS) {
        stale.push(k);
        continue;
      }
      mem.set(k, v);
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

/** Test hook: drop the memory map (and the cached DB handle) between
   unit tests. */
export function navStoreReset(): void {
  mem.clear();
  dbP = null;
}
