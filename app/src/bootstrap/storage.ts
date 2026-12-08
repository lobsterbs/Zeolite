/* Per-site storage scoping: everything is prefixed by a short stable
   hash of the site origin, so engine-origin storage is never touched
   by a proxied site and two proxied sites never see each other's
   data. Split out of the bootstrap entry; the bodies are unchanged,
   they take the page global and the site prefix as parameters.

   #37: the scoped stores are handed back to the caller so
   applyIsolation can hand storage events and window.name a reference
   to the page's own scoped Storage, and tell (via installed) whether
   prefixing actually took. */

export interface ScopedStorages {
  scopedLocal?: Storage;
  scopedSession?: Storage;
  realLocal?: Storage;
  realSession?: Storage;
  installed: boolean;
}

export function applyStorage(
  w: Record<string, unknown>,
  P: string,
): ScopedStorages {
/* The platform exposes these globals as [SameObject] accessors on the
   Window surface; a plain data property is a shape no real window has,
   and a reader that pulls .get off the own descriptor then receives
   undefined (measured: the BotGuard VM's own decode dies on exactly
   such a receive). Install accessor-shaped, value identical. */
function asAccessor(w: Record<string, unknown>, name: string, value: unknown): void {
  Object.defineProperty(w, name, {
    get: () => value,
    set: () => {},
    configurable: true,
    enumerable: true,
  });
}

  const st: ScopedStorages = { installed: true };
  const pre = (n: string) => P + n;
/* One scanner for clear/key/length: keeps the scoped Storage cheap
 and the minified bootstrap inside its CI size budget. */
function siteKeys(store: Storage): string[] {
 const ks: string[] = [];
 for (let i = 0; i < store.length; i++) {
 const k = store.key(i);
 if (k && k.startsWith(P)) ks.push(k);
 }
 return ks;
}

/* #812 de-tell: the engine's own session keys (the reload guard,
   window.name persistence) ride the same site prefix; the page
   enumeration surfaces must not list them. getItem on a known
   engine name still answers (documented residual: the names are
   engine-private). */
const HIDE = new Set(["zl:reload-guard", "__zl-name"]);
function pageKeys(store: Storage): string[] {
 return siteKeys(store).filter((k) => !HIDE.has(k.slice(P.length)));
}

{
 for (const name of ["localStorage", "sessionStorage"] as const) {
 const LS = w[name] as Storage | undefined;
 if (!LS) { st.installed = false; continue; }
 const base = {
 getItem: (k: string) => LS.getItem(pre(k)),
 setItem: (k: string, v: string) => LS.setItem(pre(k), v),
 removeItem: (k: string) => LS.removeItem(pre(k)),
 clear: () => {
 siteKeys(LS).forEach((k) => LS.removeItem(k));
 },
 key: (i: number) => {
 const k = pageKeys(LS)[i];
 return k ? k.slice(P.length) : null;
 },
 get length() {
 return pageKeys(LS).length;
 },
 };
 /* #273: named props forward to the prefixed backing store like the
    native Storage surface. ponytail: keys colliding with plain-object
    names (methods, prototype members) resolve to the object side -
    native Storage is LegacyOverrideBuiltIns; adopt per-key shadowing
    only if a site ever needs it. */
 const scoped = new Proxy(base, {
 get: (t, p) =>
  typeof p === "symbol" || p in t
   ? (t as Record<string | symbol, unknown>)[p]
   : LS.getItem(pre(p)) ?? undefined,
 set: (t, p, v) => {
  if (typeof p !== "symbol" && !(p in t)) LS.setItem(pre(p), String(v));
  else (t as Record<string | symbol, unknown>)[p] = v;
  return true;
 },
 deleteProperty: (t, p) => {
  if (typeof p !== "symbol" && !(p in t)) LS.removeItem(pre(p));
  return true;
 },
 has: (t, p) =>
  typeof p === "symbol" ? p in t : !HIDE.has(String(p)) && LS.getItem(pre(p)) !== null,
 ownKeys: () => pageKeys(LS).map((k) => k.slice(P.length)),
 getOwnPropertyDescriptor: (t, p) =>
  typeof p === "symbol"
   ? Object.getOwnPropertyDescriptor(t, p)
   : HIDE.has(String(p)) || LS.getItem(pre(p)) === null
    ? undefined
    : {
      configurable: true,
      enumerable: true,
      writable: true,
      value: LS.getItem(pre(p)),
     },
 }) as Storage;
 try {
 asAccessor(w, name, scoped);
 } catch {
 /* read-only context: storage then stays unscoped */
 st.installed = false;
 continue;
 }
 if (name === "localStorage") {
 st.scopedLocal = scoped;
 st.realLocal = LS;
 } else {
 st.scopedSession = scoped;
 st.realSession = LS;
 }
 }
}

/* ---- IndexedDB + Cache API names ---------------------------------- */
/* 1.5 Silicide: DB and cache names get the same site prefix, so two
 proxied sites never share a database or a cache, and neither ever
 touches an engine-own one (the engine's IndexedDB and Cache usage
 lives in the service worker, not the page). */
/* #35 (browser E2E): the shims install via Object.defineProperty,
 not assignment. On the Window prototype indexedDB/caches are
 accessor-only (no setter), and the bootstrap is a classic sloppy-mode
 bundle, so the old plain assignment failed SILENTLY and the raw
 unscoped globals stayed in place - the E2E virtual-context isolation
 check caught it. defineProperty either installs or throws into the
 honest fallback; it cannot fail quietly. */

{
 const IDB = w.indexedDB as IDBFactory | undefined;
 if (IDB) {
 const OPEN = IDB.open.bind(IDB);
 const DEL = IDB.deleteDatabase.bind(IDB);
 /* #555: databases() is exposed only where the host factory provides
    it, filtered to this site's prefix with the prefix stripped from
    the returned names - engine-own and other-site databases never
    appear, and the API stays honestly absent where the host lacks it
    (never faked). cmp() (2.2 Arsenide) compares two prefixed names,
    so ordering stays consistent inside the site scope; it is absent
    when the host factory does not provide it, rather than faked. */
 const shim: Record<string, unknown> = {
 open: (n: string, v?: number) => OPEN(pre(n), v),
 deleteDatabase: (n: string) => DEL(pre(n)),
 };
 const DBS = (IDB as unknown as {
   databases?: () => Promise<Array<{ name?: string; version?: number }>>;
 }).databases;
 if (typeof DBS === "function") {
   const call = DBS.bind(IDB);
   shim.databases = async () =>
     (await call())
       .filter((d) => typeof d.name === "string" && d.name.startsWith(P))
       .map((d) => ({ name: (d.name as string).slice(P.length), version: d.version }));
 }
 if (typeof IDB.cmp === "function") {
 const CMP = IDB.cmp.bind(IDB);
 /* #263: cmp() compares IndexedDB KEYS, not database names - prefixing
    the arguments would string-coerce numbers/dates/arrays and change
    the required key ordering. Database isolation lives in
    open/deleteDatabase only. */
 shim.cmp = (a: unknown, b: unknown) => CMP(a, b);
 }
 try {
 asAccessor(w, "indexedDB", shim);
 } catch {
 /* #262: a failed install must not look like scoped storage:
    the page keeps native unscoped IndexedDB, so isolation is
    incomplete and the status says so. */
 st.installed = false;
 }
 }
}

{
 const CA = w.caches as CacheStorage | undefined;
 if (CA) {
 const OPEN = CA.open.bind(CA);
 const DEL = CA.delete.bind(CA);
 const HAS = CA.has.bind(CA);
 const KEYS = CA.keys.bind(CA);
 const own = (n: string) => n.startsWith(P);
 const shim: Record<string, unknown> = {
 open: (n: string) => OPEN(pre(n)),
 delete: (n: string) => DEL(pre(n)),
 has: (n: string) => HAS(pre(n)),
 keys: () => KEYS().then((ks) => ks.filter(own).map((n) => n.slice(P.length))),
 match: async (rq: Request | string, o?: CacheQueryOptions & { cacheName?: string }) => {
 /* #264: an explicit cacheName searches only that site-owned cache;
    a nonexistent one answers undefined (native CacheStorage never
    creates a cache from match). */
 if (o && typeof o.cacheName === "string") {
 const n = pre(o.cacheName);
 if (!(await HAS(n))) return undefined;
 return (await CA.open(n)).match(rq, o);
 }
 for (const n of await KEYS()) {
 if (!own(n)) continue;
 const hit = await (await CA.open(n)).match(rq, o);
 if (hit) return hit;
 }
 return undefined;
 },
 };
 try {
 asAccessor(w, "caches", shim);
 } catch {
 /* #262: same honest-failure rule as IndexedDB above. */
 st.installed = false;
 }
 }
}


return st;
}

