

import { extensions } from "./manager";
import { normalizeExtensionPath } from "./origin";
import { contentScriptMatches } from "./content-scripts";
import { REGISTRATIONS } from "./registrations";
import { BRIDGE_SOURCE } from "./bridge";
import { LISTENER_SOURCE } from "./scripting";
import { PAGE_BRIDGE_SOURCE } from "./pagebridge";
import { ACTION } from "./action";
import { pageCallList, pageNamespaceList } from "./pageapi";
import { devtoolsBindingOf, registerDevtoolsClient } from "./devtools";
import { recordI18n, resolvePackageI18n, substituteCss, substituteManifestStrings } from "./i18n";
import type { ExtensionRecord } from "./types";

export const EXT_ROUTE = "/zl-ext/";
export const CS_ROUTE = "/zl-cs/";

export type ServeReq =
  | { kind: "war"; id: string; path: string }
  | { kind: "pagejs"; id: string }
  | { kind: "bridge"; id: string }
  | { kind: "cs"; id: string; path: string }
  | { kind: "listener"; id: string };

const EXT_ID_RE = /^[a-f0-9]{32}$/;

export function parseServePath(pathname: string): ServeReq | null {
  if (pathname === CS_ROUTE + "__scripting.js") return { kind: "listener", id: "" };
  if (pathname.startsWith(EXT_ROUTE)) {
    const rest = pathname.slice(EXT_ROUTE.length);
    const slash = rest.indexOf("/");
    const id = slash === -1 ? rest : rest.slice(0, slash);
    const p = slash === -1 ? "/" : rest.slice(slash);
    if (!EXT_ID_RE.test(id)) return null;
    if (p === "/__page.js") return { kind: "pagejs", id };
    const norm = normalizeExtensionPath(p);
    return norm ? { kind: "war", id, path: norm } : null;
  }
  if (pathname.startsWith(CS_ROUTE)) {
    const rest = pathname.slice(CS_ROUTE.length);
    const slash = rest.indexOf("/");
    const id = slash === -1 ? rest : rest.slice(0, slash);
    const p = slash === -1 ? "/" : rest.slice(slash);
    if (!EXT_ID_RE.test(id)) return null;
    if (p === "/__bridge.js") return { kind: "bridge", id };
    const norm = normalizeExtensionPath(p);
    return norm ? { kind: "cs", id, path: norm } : null;
  }
  return null;
}

const MIME: Record<string, string> = {
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  html: "text/html; charset=utf-8",
  json: "application/json",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  webp: "image/webp",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  txt: "text/plain; charset=utf-8",
};


async function cssAssetResponse(rec: ExtensionRecord, bytes: Uint8Array, path: string): Promise<Response> {
  if (path.slice(-4) !== ".css") return assetResponse(bytes, path);
  const res = await recordI18n(rec, (p) => extensions.getResource(rec.id, p, { fromWeb: false }));
  return assetResponse(new TextEncoder().encode(substituteCss(new TextDecoder().decode(bytes), res)), path);
}

function assetResponse(bytes: Uint8Array, path: string): Response {
  const ext = (path.split(".").pop() ?? "").toLowerCase();
  const ct = MIME[ext] ?? "application/octet-stream";
  const copy = bytes.slice();
  return new Response(copy.buffer as ArrayBuffer, {
    headers: { "content-type": ct, "cache-control": "no-store" },
  });
}

function notFound(): Response {
  return new Response("zeolite: extension resource not found", {
    status: 404,
    headers: { "content-type": "text/plain" },
  });
}


function isHtmlPath(path: string): boolean {
  return /\.html?$/i.test(path);
}

function htmlWithPageScript(bytes: Uint8Array, id: string): Response {
  const html = new TextDecoder().decode(bytes);
  
  const tag =
    '<base href="' + EXT_ROUTE + id + '/">' +
    '<script src="' + EXT_ROUTE + id + '/__page.js"></script>';
  
  const start = html.search(/<head(?=[\s/>])/i);
  const close = start < 0 ? -1 : html.indexOf(">", start);
  const body =
    close < 0 ? tag + html : html.slice(0, close + 1) + tag + html.slice(close + 1);
  return new Response(body, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}


function csFilesForPage(rec: ExtensionRecord, pageUrl: string | null | undefined): Set<string> {
  const s = new Set<string>();
  if (!pageUrl) return s;
  for (const cs of [...rec.contentScripts, ...REGISTRATIONS.specsFor(rec.id)]) {
    if (!contentScriptMatches(cs, pageUrl, false)) continue;
    for (const f of cs.js) s.add(f.startsWith("/") ? f : "/" + f);
    for (const f of cs.css) s.add(f.startsWith("/") ? f : "/" + f);
  }
  return s;
}

interface CsCfg {
  ext?: unknown;
  js?: unknown;
  css?: unknown;
  runAt?: unknown;
}

function isCfg(v: unknown): v is CsCfg {
  if (typeof v !== "object" || v === null) return false;
  const c = v as Record<string, unknown>;
  if (Array.isArray(c.js) && c.js.some((x) => typeof x !== "string")) return false;
  if (Array.isArray(c.css) && c.css.some((x) => typeof x !== "string")) return false;
  const r = c.runAt;
  return (
    r === undefined ||
    r === "document_start" ||
    r === "document_end" ||
    r === "document_idle"
  );
}


const PAGE_TOKEN_TTL = 5 * 60 * 1000;
const pageTokens = new Map<string, { extId: string; path: string; minted: number; devtoolsTabId?: number }>();

export function mintPageToken(extId: string, path: string, devtoolsTabId?: number): string {
  const tok = crypto.randomUUID();
  pageTokens.set(tok, { extId, path, minted: Date.now(), ...(devtoolsTabId !== undefined ? { devtoolsTabId } : {}) });
  return tok;
}


export function pageTokenDevtoolsTab(extId: string, path: string, token: string): number | null {
  const e = pageTokens.get(token);
  if (!e || e.extId !== extId || e.path !== path || typeof e.devtoolsTabId !== "number") return null;
  return e.devtoolsTabId;
}

export function checkPageToken(extId: string, path: string, token: string): boolean {
  const e = pageTokens.get(token);
  if (!e) return false;
  if (Date.now() - e.minted > PAGE_TOKEN_TTL || e.extId !== extId || e.path !== path) {
    pageTokens.delete(token);
    return false;
  }
  return true;
}


export function extPageOpenUrl(
  rec: ExtensionRecord,
  which: "options" | "popup" | "devtools",
  tabId?: number | null,
): string | null {
  if (!rec.enabled) return null;
  if (which === "devtools" && typeof tabId !== "number") return null;
  let raw: string | null | undefined = null;
  if (which === "options") {
    raw = rec.options?.page;
  } else if (which === "devtools") {
    
    raw = rec.devtoolsPage ?? null;
  } else {
    const kind = rec.action?.kind;
    raw = kind ? (ACTION.popupFor(rec, kind, tabId) ?? rec.action?.defaultPopup) : rec.action?.defaultPopup;
  }
  if (!raw) return null;
  const norm = normalizeExtensionPath(raw.startsWith("/") ? raw : "/" + raw);
  if (!norm) return null;
  return norm + "?zlExt=" + rec.id + "&zlPageTok=" + mintPageToken(rec.id, norm, which === "devtools" ? (tabId as number) : undefined);
}


function bareRootNavRedirect(rec: ExtensionRecord, path: string): Response | null {
  if (path !== "/") return null;
  const raw = rec.options?.page;
  if (!raw) return null;
  const norm = normalizeExtensionPath(raw.startsWith("/") ? raw : "/" + raw);
  if (!norm || norm === "/") return null;
  return new Response(null, {
    status: 302,
    headers: {
      location: norm + "?zlExt=" + rec.id + "&zlPageTok=" + mintPageToken(rec.id, norm),
      "cache-control": "no-store",
    },
  });
}


const pageClients = new Map<string, string>();

export function registerPageClient(clientId: string | undefined, extId: string): void {
  if (clientId) pageClients.set(clientId, extId);
}

export function pageClientOf(clientId: string | undefined): string | null {
  return clientId ? (pageClients.get(clientId) ?? null) : null;
}


export function pageClientsOf(extId: string): string[] {
  const out: string[] = [];
  for (const [clientId, id] of pageClients) {
    if (id === extId) out.push(clientId);
  }
  return out;
}



export interface RootedPageGrant {
  extId: string;
  path: string;
}

export function rootedPageGrant(
  req: Request,
  url: URL,
  clientId: string | undefined,
): RootedPageGrant | null {
  if (req.method !== "GET" && req.method !== "HEAD") return null;
  const extId = url.searchParams.get("zlExt") ?? "";
  if (!EXT_ID_RE.test(extId)) return null;
  const path = normalizeExtensionPath(url.pathname);
  if (path === null || !isHtmlPath(path)) return null;
  const rec = extensions.get(extId);
  if (!rec || !rec.enabled) return null;
  const token = url.searchParams.get("zlPageTok") ?? "";
  if (!(checkPageToken(extId, path, token) || pageClientOf(clientId) === extId)) {
    return null;
  }
  return { extId, path };
}

export async function serveRootedExtPage(
  grant: RootedPageGrant,
  resultingClientId: string | undefined,
): Promise<Response> {
  
  registerPageClient(resultingClientId, grant.extId);
  const own = await extensions.getResource(grant.extId, grant.path, { fromWeb: false });
  if (!own) return notFound();
  return htmlWithPageScript(own, grant.extId);
}


const CS_AUTH_CAP = 512;
const CS_SERVED_CAP = 1024;
const csAuths = new Map<string, { clientId: string; extId: string | null }>();
const csServed = new Map<string, string>();

export function mintCsAuth(clientId: string, extId: string | null): string {
  const secret = crypto.randomUUID();
  if (csAuths.size >= CS_AUTH_CAP) {
    const oldest = csAuths.keys().next().value;
    if (oldest !== undefined) csAuths.delete(oldest);
  }
  csAuths.set(secret, { clientId, extId });
  return secret;
}

export function csAuthOk(
  clientId: string | undefined,
  extId: string,
  auth: unknown,
): boolean {
  if (typeof auth !== "string" || auth === "" || !clientId) return false;
  const b = csAuths.get(auth);
  if (!b || b.clientId !== clientId) return false;
  
  if (b.extId !== null && b.extId !== extId) return false;
  csAuths.delete(auth);
  csAuths.set(auth, b);
  return true;
}

function rememberServed(serveKey: string, secret: string): void {
  if (csServed.size >= CS_SERVED_CAP) {
    const oldest = csServed.keys().next().value;
    if (oldest !== undefined) csServed.delete(oldest);
  }
  csServed.set(serveKey, secret);
}

export interface ServeCtx {
  nav: boolean;
  clientId?: string;
  resultingClientId?: string;
  
  dest?: string;
  
  pageUrl?: string | null;
}

export async function serveExtensionAsset(req: Request, url: URL, ctx?: ServeCtx): Promise<Response> {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return new Response("zeolite: method not allowed", { status: 405 });
  }
  const sr = parseServePath(url.pathname);
  if (!sr) return notFound();
  if (sr.kind === "listener") {
    
    if (req.method !== "GET" || !ctx?.clientId) return notFound();
    const lkey = ctx.clientId + "|__scripting";
    if (csServed.has(lkey)) return notFound();
    const auth = mintCsAuth(ctx.clientId, null);
    rememberServed(lkey, auth);
    return new Response(
      LISTENER_SOURCE + ")(" + JSON.stringify(auth) + ");",
      {
        headers: {
          "content-type": "text/javascript; charset=utf-8",
          "cache-control": "no-store",
        },
      },
    );
  }
  const rec = extensions.get(sr.id);
  if (!rec || !rec.enabled) return notFound();

  if (sr.kind === "bridge") {
    let cfg: unknown = null;
    try {
      cfg = JSON.parse(url.searchParams.get("cfg") ?? "null");
    } catch {
      /* malformed cfg: refused below */
    }
    if (!isCfg(cfg)) {
      return new Response("zeolite: bad bridge cfg", {
        status: 400,
        headers: { "content-type": "text/plain" },
      });
    }
    
    const allowed = csFilesForPage(rec, ctx?.pageUrl);
    const norm = (p: unknown): string | null =>
      typeof p === "string" ? (p.startsWith("/") ? p : "/" + p) : null;
    const js = (Array.isArray(cfg.js) ? cfg.js : [])
      .map(norm)
      .filter((p: string | null): p is string => p !== null && allowed.has(p))
      .map((p) => CS_ROUTE + sr.id + p);
    const css = (Array.isArray(cfg.css) ? cfg.css : [])
      .map(norm)
      .filter((p: string | null): p is string => p !== null && allowed.has(p))
      .map((p) => CS_ROUTE + sr.id + p);
    const runAt =
      cfg.runAt === "document_start" || cfg.runAt === "document_end"
        ? cfg.runAt
        : "document_idle";
    
    if (req.method !== "GET" || !ctx?.clientId) return notFound();
    const serveKey =
      ctx.clientId + "|" + sr.id + "|" + JSON.stringify({ js, css, runAt });
    if (csServed.has(serveKey)) return notFound();
    const auth = mintCsAuth(ctx.clientId, sr.id);
    rememberServed(serveKey, auth);
    const body =
      BRIDGE_SOURCE +
      ")(" +
      JSON.stringify({ ext: sr.id, js, css, runAt }) +
      "," +
      JSON.stringify(auth) +
      ");";
    return new Response(body, {
      headers: {
        "content-type": "text/javascript; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  }

  if (sr.kind === "cs") {
    
    if (!csFilesForPage(rec, ctx?.pageUrl).has(sr.path)) {
      
      return notFound();
    }
    const bytes = await extensions.getResource(sr.id, sr.path, { fromWeb: false });
    return bytes ? await cssAssetResponse(rec, bytes, sr.path) : notFound();
  }

  if (sr.kind === "pagejs") {
    
    
    const i18n = await resolvePackageI18n(
      typeof rec.manifest.default_locale === "string" ? rec.manifest.default_locale : "",
      (p) => extensions.getResource(sr.id, p, { fromWeb: false }),
    );
    const body =
      "var ZL_PAGE_CFG = " +
      JSON.stringify({
        ext: sr.id,
        base: EXT_ROUTE + sr.id,
        
        manifest: substituteManifestStrings(rec.manifest, i18n),
        calls: pageCallList(rec, devtoolsBindingOf(ctx?.clientId) !== null),
        ns: pageNamespaceList(rec),
        i18n: { locale: i18n.locale, messages: i18n.messages },
        
        ...(devtoolsBindingOf(ctx?.clientId)
          ? { devtoolsTabId: devtoolsBindingOf(ctx?.clientId)!.tabId }
          : {}),
      }) +
      ";\n" +
      PAGE_BRIDGE_SOURCE;
    return new Response(body, {
      headers: {
        "content-type": "text/javascript; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  }

  
  const nav = ctx?.nav === true;
  const pageExt = pageClientOf(ctx?.clientId);
  if (nav && (checkPageToken(sr.id, sr.path, url.searchParams.get("zlPageTok") ?? "") || pageExt === sr.id)) {
    registerPageClient(ctx?.resultingClientId, sr.id);
    
    const dtok = url.searchParams.get("zlPageTok") ?? "";
    const dtab = dtok ? pageTokenDevtoolsTab(sr.id, sr.path, dtok) : null;
    if (dtab !== null) registerDevtoolsClient(ctx?.resultingClientId, sr.id, dtab);
    const own = await extensions.getResource(sr.id, sr.path, { fromWeb: false });
    
    if (!own) return bareRootNavRedirect(rec, sr.path) ?? notFound();
    return isHtmlPath(sr.path) ? htmlWithPageScript(own, sr.id) : await cssAssetResponse(rec, own, sr.path);
  }
  if (!nav && pageExt === sr.id) {
    
    if (ctx?.dest === "worker" && ctx?.resultingClientId) {
      registerPageClient(ctx.resultingClientId, sr.id);
    }
    const own = await extensions.getResource(sr.id, sr.path, { fromWeb: false });
    return own ? await cssAssetResponse(rec, own, sr.path) : notFound();
  }
  
  if (!nav) {
    const tok = url.searchParams.get("zlPageTok") ?? "";
    if (tok && checkPageToken(sr.id, sr.path, tok)) {
      const own = await extensions.getResource(sr.id, sr.path, { fromWeb: false });
      return own ? await cssAssetResponse(rec, own, sr.path) : notFound();
    }
  }

  
  const bytes = await extensions.getResource(sr.id, sr.path, {
    fromWeb: true,
    pageUrl: ctx?.pageUrl ?? null,
    fromExtensionId: pageClientOf(ctx?.clientId),
  });
  
  if (bytes) return await cssAssetResponse(rec, bytes, sr.path);
  return ctx?.nav === true ? (bareRootNavRedirect(rec, sr.path) ?? notFound()) : notFound();
}
