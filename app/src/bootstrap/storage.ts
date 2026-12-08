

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

function siteKeys(store: Storage): string[] {
 const ks: string[] = [];
 for (let i = 0; i < store.length; i++) {
 const k = store.key(i);
 if (k && k.startsWith(P)) ks.push(k);
 }
 return ks;
}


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



{
 const IDB = w.indexedDB as IDBFactory | undefined;
 if (IDB) {
 const OPEN = IDB.open.bind(IDB);
 const DEL = IDB.deleteDatabase.bind(IDB);
 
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
 
 shim.cmp = (a: unknown, b: unknown) => CMP(a, b);
 }
 try {
 asAccessor(w, "indexedDB", shim);
 } catch {
 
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

