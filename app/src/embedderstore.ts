/* Durable embedder-origin record (Xylene #299 follow-up, 2026-12-02).
   The SW's in-memory embedder origin (zl:embedderOrigin) died with
   every worker restart, leaving a cold-started worker unregistered
   until the boot page's zl:relayLost heal re-posted it - exactly the
   window in which a stray top-level load could be served. This store
   mirrors the record per engine origin so the stray top-level gate
   (embedderGateActive in swstate) is active from the worker's first
   fetch.

   Trust model unchanged from the memory-only version: the value is a
   public HTTPS origin already exposed to proxied pages through
   zl:getEmbedder, and it is only ever used as a postMessage
   targetOrigin and as the recapture fold target. A same-origin
   proxied script can already set the memory value via
   zl:embedderOrigin, so persisting it adds no new capability
   (same-origin scripts can reach unwrapped storage through
   window.top/about:blank, per the #606 trust model). Storage
   unavailable = memory-only, the previous behavior. */
const DB_NAME = "zl-embedder";
const STORE = "kv";
const ID = "origin";
const ORIGIN_RE = /^https:\/\/[^/]+$/;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("zl-embedder open failed"));
  });
}

function getText(db: IDBDatabase, id: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE).objectStore(STORE).get(id);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("zl-embedder get failed"));
  });
}

function putText(db: IDBDatabase, id: string, value: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(value, id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("zl-embedder put failed"));
    tx.onabort = () => reject(tx.error ?? new Error("zl-embedder put aborted"));
  });
}

function delText(db: IDBDatabase, id: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("zl-embedder delete failed"));
    tx.onabort = () => reject(tx.error ?? new Error("zl-embedder delete aborted"));
  });
}

/** The persisted embedder origin, or "" (first boot, storage
    unavailable, or a corrupt record). One retry on a failed read: a
    transient IDB failure must not be mistaken for no record. */
export async function loadEmbedderOrigin(): Promise<string> {
  try {
    const db = await openDb();
    let got: unknown;
    try {
      got = await getText(db, ID);
    } catch {
      got = await getText(db, ID);
    }
    return typeof got === "string" && ORIGIN_RE.test(got) ? got : "";
  } catch {
    return "";
  }
}

/** Persist a valid HTTPS origin; anything else is refused and never
    clears an existing record. Failures are swallowed: memory-only is
    the documented fallback. */
export async function saveEmbedderOrigin(o: string): Promise<void> {
  if (!ORIGIN_RE.test(o)) return;
  try {
    const db = await openDb();
    await putText(db, ID, o);
  } catch {
    /* memory-only */
  }
}

/** Drop the record (teardown/engine switch). */
export async function clearEmbedderOrigin(): Promise<void> {
  try {
    const db = await openDb();
    await delText(db, ID);
  } catch {
    /* nothing durable to clear */
  }
}
