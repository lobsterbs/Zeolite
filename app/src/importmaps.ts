

/** Document scan bounds, mirroring sri.ts. */
export const IMPORTMAP_SCAN_TEXT_MAX = 256 * 1024;
export const IMPORTMAP_BODY_CAP = 256 * 1024;
export const IMPORTMAP_PAGES_CAP = 64;
export const IMPORTMAP_ENTRIES_CAP = 256;


function attrValue(tag: string, name: string): string | null {
  const m = tag.match(new RegExp("(?:^|\\s)" + name + "[\\s]*=[\\s]*([^\\s>]+)", "i"));
  if (!m) return null;
  let v = m[1];
  if (v.length > 1 && ((v[0] === '"' && v.endsWith('"')) || (v[0] === "'" && v.endsWith("'")))) {
    v = v.slice(1, -1);
  }
  return v;
}


export function pageKeyOf(url: string, origin: string): string | null {
  try {
    const u = new URL(url, origin);
    u.hash = "";
    return u.href;
  } catch {
    return null;
  }
}

export interface ImportmapScanner {
  feed(text: string): void;
}


export function importmapScanner(note: (body: string) => void): ImportmapScanner {
  let pending = "";
  let fed = 0;
  let capturing = false;
  let truncated = false;
  let body = "";
  let done = false;
  return {
    feed(text: string): void {
      if (done) return;
      pending += text;
      fed += text.length;
      for (;;) {
        if (!capturing) {
          const lt = pending.indexOf("<");
          if (lt === -1) {
            pending = "";
            break;
          }
          const gt = pending.indexOf(">", lt);
          if (gt === -1) {
            pending = pending.slice(lt);
            if (pending.length > 65536) pending = "";
            break;
          }
          const tag = pending.slice(lt, gt + 1);
          if (/^<\s*script\b/i.test(tag)) {
            const tv = attrValue(tag, "type");
            const t = tv ? tv.split(";")[0].trim().toLowerCase() : "";
            if (t === "importmap") {
              capturing = true;
              truncated = false;
              body = "";
            }
          }
          pending = pending.slice(gt + 1);
          continue;
        }
        const m = /<\/script/i.exec(pending);
        if (m) {
          body += pending.slice(0, m.index);
          pending = pending.slice(m.index);
          if (!truncated && body.length <= IMPORTMAP_BODY_CAP) note(body);
          capturing = false;
          body = "";
          continue;
        }
        
        const hold = Math.min(8, pending.length);
        body += pending.slice(0, pending.length - hold);
        if (body.length > IMPORTMAP_BODY_CAP) truncated = true;
        pending = pending.slice(pending.length - hold);
        break;
      }
      if (fed >= IMPORTMAP_SCAN_TEXT_MAX) done = true;
    },
  };
}

/* ---- per-page registry (memory-only, SW lifetime) ---- */


export type MappedTarget = string | string[] | null;


export interface PageImportmap {
  imports: Map<string, MappedTarget>;
  scopes: Map<string, Map<string, MappedTarget>>;
}

export interface ImportmapRegistry {
  /** pageKey -> merged map state */
  pages: Map<string, PageImportmap>;
}

/** Scope-map cap: the merged per-page scope count. */
export const IMPORTMAP_SCOPES_CAP = 32;

export function newImportmapRegistry(): ImportmapRegistry {
  return { pages: new Map() };
}


function isUrlLike(s: string): boolean {
  return /^[a-z][a-z0-9+.\-]*:/i.test(s) || s.startsWith("/") || s.startsWith(".") ||
    s.startsWith("#") || s.startsWith("?");
}


function mapTarget(v: unknown): MappedTarget | undefined {
  if (v === null) return null;
  if (typeof v === "string") return isUrlLike(v) ? v : undefined;
  if (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && isUrlLike(x as string))) {
    return v as string[];
  }
  return undefined;
}


function collectEntries(obj: Record<string, unknown>, cap: number): Map<string, MappedTarget> {
  const m = new Map<string, MappedTarget>();
  for (const [k, v] of Object.entries(obj)) {
    const t = mapTarget(v);
    if (t === undefined) continue;
    m.set(k, t);
    if (m.size >= cap) break;
  }
  return m;
}


function normalizeScopeKey(pageKey: string, raw: string): string | null {
  try {
    const u = new URL(raw, pageKey);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (!u.href.endsWith("/")) return u.href + "/";
    return u.href;
  } catch {
    return null;
  }
}


export function importmapReset(reg: ImportmapRegistry, pageKey: string): void {
  reg.pages.delete(pageKey);
}


export function importmapNote(reg: ImportmapRegistry, pageKey: string, bodyText: string): void {
  let doc: unknown;
  try {
    doc = JSON.parse(bodyText);
  } catch {
    return;
  }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) return;
  const d = doc as { imports?: unknown; scopes?: unknown };
  const importsObj = d.imports;
  const scopesObj = d.scopes;
  const hasImports = typeof importsObj === "object" && importsObj !== null && !Array.isArray(importsObj);
  const hasScopes = typeof scopesObj === "object" && scopesObj !== null && !Array.isArray(scopesObj);
  if (!hasImports && !hasScopes) return;
  let page = reg.pages.get(pageKey);
  if (!page) {
    if (reg.pages.size >= IMPORTMAP_PAGES_CAP) {
      const oldest = reg.pages.keys().next().value;
      if (oldest !== undefined) reg.pages.delete(oldest);
    }
    page = { imports: new Map(), scopes: new Map() };
    reg.pages.set(pageKey, page);
  }
  if (hasImports) {
    for (const [k, v] of collectEntries(importsObj as Record<string, unknown>, IMPORTMAP_ENTRIES_CAP)) {
      if (!page.imports.has(k)) {
        if (page.imports.size >= IMPORTMAP_ENTRIES_CAP) break;
        page.imports.set(k, v);
      }
    }
  }
  if (hasScopes) {
    for (const [rawScope, mapObj] of Object.entries(scopesObj as Record<string, unknown>)) {
      if (page.scopes.size >= IMPORTMAP_SCOPES_CAP) break;
      
      if (typeof mapObj !== "object" || mapObj === null || Array.isArray(mapObj)) continue;
      const prefix = normalizeScopeKey(pageKey, rawScope);
      if (!prefix) continue;
      
      if (page.scopes.has(prefix)) continue;
      page.scopes.set(prefix, collectEntries(mapObj as Record<string, unknown>, IMPORTMAP_ENTRIES_CAP));
    }
  }
}


function resolveIn(m: Map<string, MappedTarget>, spec: string, pageKey: string): string | null | undefined {
  const resolveTarget = (v: MappedTarget, append: string): string | null => {
    if (v === null) return null;
    const list = Array.isArray(v) ? v : [v];
    for (const s of list) {
      try {
        const u = new URL(s + append, pageKey);
        if (u.protocol === "http:" || u.protocol === "https:") return u.href;
      } catch {
        /* try the next fallback */
      }
    }
    return null;
  };
  const exact = m.get(spec);
  if (exact !== undefined) return resolveTarget(exact, "");
  let bestKey = "";
  let bestVal: MappedTarget | undefined;
  for (const [k, v] of m) {
    if (k.endsWith("/") && k.length > bestKey.length && spec.startsWith(k)) {
      bestKey = k;
      bestVal = v;
    }
  }
  if (!bestKey) return undefined;
  return resolveTarget(bestVal as MappedTarget, spec.slice(bestKey.length));
}


export function resolveBareImportFor(
  reg: ImportmapRegistry,
  pageKey: string,
  importerUrl: string | null,
  spec: string,
): string | null {
  const page = reg.pages.get(pageKey);
  if (!page) return null;
  if (importerUrl) {
    
    const prefixes = [...page.scopes.keys()]
      .filter((p) => importerUrl.startsWith(p))
      .sort((a, b) => b.length - a.length);
    for (const p of prefixes) {
      const hit = resolveIn(page.scopes.get(p) as Map<string, MappedTarget>, spec, pageKey);
      if (hit !== undefined) return hit;
    }
  }
  return resolveIn(page.imports, spec, pageKey) ?? null;
}


export function resolveBareImport(reg: ImportmapRegistry, pageKey: string, spec: string): string | null {
  const page = reg.pages.get(pageKey);
  if (!page) return null;
  return resolveIn(page.imports, spec, pageKey) ?? null;
}
