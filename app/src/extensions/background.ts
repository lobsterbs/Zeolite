

import { extensions } from "./manager";
import { getExtensionContext, MESSENGER } from "./context";
import { idbGet, idbPut, openDb, STORE_META } from "./idb";
import type { ExtensionId, ExtensionRecord } from "./types";

const BOOT_MARKER = "zl-boot:";
const SW_IDLE_MS = 30_000;


export function buildBackgroundDocument(
  loadScript?: (src: string) => Promise<void>,
): Record<string, unknown> {
  
  const maybeLoad = (el: Record<string, unknown>): void => {
    if (el.tagName !== "SCRIPT" || el.loaded === true) return;
    const src = String(el["attr:src"] ?? el.src ?? "");
    if (!src || !loadScript) return;
    el.loaded = true;
    void loadScript(src).then(
      () => {
        if (typeof el.onload === "function") (el.onload as () => void)();
      },
      () => {
        if (typeof el.onerror === "function") (el.onerror as () => void)();
      },
    );
  };
  const makeNode = (tag: string): Record<string, unknown> => {
    const el: Record<string, unknown> = {
      tagName: tag.toUpperCase(),
      style: {},
      onload: null,
      onerror: null,
      parentNode: null,
      children: [] as unknown[],
      setAttribute(k: unknown, v: unknown) {
        el["attr:" + String(k)] = String(v);
      },
      getAttribute(k: unknown) {
        const v = el["attr:" + String(k)];
        return v === undefined ? null : v;
      },
      removeAttribute(k: unknown) {
        delete el["attr:" + String(k)];
      },
      appendChild(c: unknown) {
        (el.children as unknown[]).push(c);
        if (c !== null && typeof c === "object") {
          const node = c as Record<string, unknown>;
          node.parentNode = el;
          maybeLoad(node);
        }
        return c;
      },
      removeChild(c: unknown) {
        const kids = el.children as unknown[];
        const i = kids.indexOf(c);
        if (i >= 0) kids.splice(i, 1);
        if (c !== null && typeof c === "object") {
          (c as Record<string, unknown>).parentNode = null;
        }
        return c;
      },
    };
    return el;
  };
  const head = makeNode("head");
  return {
    readyState: "complete",
    currentScript: null,
    head,
    body: makeNode("body"),
    documentElement: makeNode("html"),
    createElement: (tag: unknown) => makeNode(String(tag)),
    createTextNode: (text: unknown) => ({ data: String(text), parentNode: null }),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
}

export function buildBackgroundSelf(
  apiObj: Record<string, unknown>,
  opts?: { document?: Record<string, unknown> },
): object {
  
  const workerGlobal = globalThis as Record<string, unknown>;
  const bag: Record<string, unknown> = {};
  const self: object = new Proxy(
    {},
    {
      get: (_t, prop) => {
        const name = String(prop);
        if (name === "addEventListener") return () => undefined;
        if (name === "window" || name === "self" || name === "top" || name === "parent") {
          return self;
        }
        if (name === "document") return opts?.document;
        if (Object.prototype.hasOwnProperty.call(bag, name)) return bag[name];
        const v = apiObj[name];
        return v === undefined ? workerGlobal[name] : v;
      },
      set: (_t, prop, value) => {
        const name = String(prop);
        if (
          name !== "location" && name !== "document" && name !== "window" &&
          name !== "self" && name !== "top" && name !== "parent"
        ) {
          bag[name] = value;
        }
        return true;
      },
    },
  ) as unknown as object;
  return self;
}


export function backgroundIsServiceWorker(rec: ExtensionRecord): boolean {
  const bg = rec.background;
  return bg !== null && bg.scripts.length === 0 && bg.page === null && bg.serviceWorker !== null;
}

const swRunning = new Set<ExtensionId>();
const idleTimers = new Map<ExtensionId, ReturnType<typeof setTimeout>>();


const suspendEvents = new Map<ExtensionId, { _listeners: Set<() => void> }>();


export function registerSuspendEvent(id: ExtensionId, ev: { _listeners: Set<() => void> }): void {
  suspendEvents.set(id, ev);
}

function armIdleTimer(id: ExtensionId): void {
  const prev = idleTimers.get(id);
  if (prev) clearTimeout(prev);
  idleTimers.set(id, setTimeout(() => idleTerminate(id), SW_IDLE_MS));
}


export function idleTerminate(id: ExtensionId): void {
  const t = idleTimers.get(id);
  if (t) {
    clearTimeout(t);
    idleTimers.delete(id);
  }
  if (!swRunning.delete(id)) return;
  
  const suspend = suspendEvents.get(id);
  if (suspend) {
    for (const l of [...suspend._listeners]) {
      try {
        l();
      } catch {
        /* one bad listener must not break the teardown */
      }
    }
  }
  MESSENGER.clear(id);
  const rec = extensions.get(id);
  if (rec && rec.state === "running") extensions.setState(id, "installed", null);
}


export async function wakeExtension(id: ExtensionId): Promise<void> {
  const rec = extensions.get(id);
  if (!rec || !rec.enabled || rec.state === "error") return;
  if (!backgroundIsServiceWorker(rec)) return;
  if (swRunning.has(id)) {
    armIdleTimer(id);
    return;
  }
  swRunning.add(id);
  await bootExtension(rec, { swWake: true });
  if (extensions.get(id)?.state === "error") {
    swRunning.delete(id);
    return;
  }
  armIdleTimer(id);
}


export async function bootInstalled(id: ExtensionId): Promise<void> {
  const rec = extensions.get(id);
  if (!rec || !rec.enabled || rec.state !== "installed") return;
  if (backgroundIsServiceWorker(rec)) return;
  try {
    await bootExtension(rec);
  } catch {
    
  }
}

export async function bootEnabled(): Promise<void> {
  for (const rec of extensions.list()) {
    if (!rec.enabled) continue;
    const bg = rec.background;
    if (!bg || (bg.scripts.length === 0 && !bg.page)) continue;
    
    if (backgroundIsServiceWorker(rec)) continue;
    try {
      await bootExtension(rec);
    } catch (e) {
      
      void e;
    }
  }
}

export async function bootExtension(
  rec: ExtensionRecord,
  opts?: { swWake?: boolean },
): Promise<void> {
  const live = extensions.get(rec.id);
  if (!live || !live.enabled) return;
  const ctx = await getExtensionContext(live);
  const db = await openDb();
  const first = (await idbGet(db, STORE_META, BOOT_MARKER + live.id)) === undefined;

  extensions.setState(live.id, "starting", null);
  try {
    const code: string[] = [];
    const bg = live.background;
    if (bg && bg.serviceWorker && bg.scripts.length === 0 && !bg.page) {
      
      const bytes = await extensions.getResource(live.id, bg.serviceWorker, { fromWeb: false });
      if (!bytes) throw new Error("background service worker missing from package: " + bg.serviceWorker);
      code.push(new TextDecoder().decode(bytes));
    } else if (live.background?.page) {
      
      const pagePath = live.background.page;
      const pageBytes = await extensions.getResource(live.id, pagePath, { fromWeb: false });
      if (!pageBytes) {
        throw new Error("background page missing from package: " + pagePath);
      }
      const page = new TextDecoder().decode(pageBytes);
      const dir = pagePath.includes("/") ? pagePath.slice(0, pagePath.lastIndexOf("/") + 1) : "";
      const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
      let m: RegExpExecArray | null;
      while ((m = scriptRe.exec(page)) !== null) {
        const attrs = m[1];
        const srcMatch = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
        if (srcMatch) {
          const raw = (srcMatch[1] || srcMatch[2] || "").split("?")[0].split("#")[0];
          if (!raw) continue;
          const target = raw.startsWith("/") ? raw : dir + raw;
          const bytes = await extensions.getResource(live.id, target, { fromWeb: false });
          if (!bytes) throw new Error("background script missing from package: " + raw);
          code.push(new TextDecoder().decode(bytes));
          continue;
        }
        
        const typeMatch = /\btype\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
        const type = (typeMatch?.[1] || typeMatch?.[2] || "").toLowerCase();
        if (type && type !== "text/javascript" && type !== "application/javascript") continue;
        if (m[2].trim()) code.push(m[2]);
      }
    } else {
      for (const s of bg?.scripts ?? []) {
        const bytes = await extensions.getResource(live.id, s, { fromWeb: false });
        if (!bytes) throw new Error("background script missing from package: " + s);
        code.push(new TextDecoder().decode(bytes));
      }
    }
    
    const apiObj = ctx.api.browser as Record<string, unknown>;
    
    const isSwBg = backgroundIsServiceWorker(rec);
    const pageDir =
      bg?.page && bg.page.includes("/")
        ? bg.page.slice(0, bg.page.lastIndexOf("/") + 1)
        : "";
    const docStub = isSwBg
      ? undefined
      : buildBackgroundDocument(
          async (src: string): Promise<void> => {
            let path = src.split("?")[0].split("#")[0];
            const scheme = path.indexOf("://");
            if (scheme >= 0) {
              const rest = path.slice(scheme + 3);
              const slash = rest.indexOf("/");
              path = slash >= 0 ? rest.slice(slash) : "/" + rest;
            }
            if (!path.startsWith("/")) path = pageDir + path;
            const bytes = await extensions.getResource(live.id, path, {
              fromWeb: false,
            });
            if (!bytes) {
              throw new Error("background script missing from package: " + src);
            }
            const evalFn = new Function(
              "browser",
              "chrome",
              "self",
              "document",
              "window",
              '"use strict";\n' +
                new TextDecoder().decode(bytes),
            );
            evalFn(
              ctx.api.browser,
              ctx.api.chrome,
              sandboxSelf,
              docStub,
              sandboxSelf,
            );
          },
        );
    const sandboxSelf = isSwBg
      ? buildBackgroundSelf(apiObj)
      : buildBackgroundSelf(apiObj, {
          document: docStub as Record<string, unknown>,
        });
    const fn = new Function(
      "browser",
      "chrome",
      "self",
      "document",
      "window",
      '"use strict";\n' + code.join("\n;\n"),
    );
    
    const g = globalThis as Record<string, unknown>;
    const prevBrowser = g.browser;
    const prevChrome = g.chrome;
    g.browser = ctx.api.browser;
    g.chrome = ctx.api.chrome;
    try {
      fn(ctx.api.browser, ctx.api.chrome, sandboxSelf, docStub, sandboxSelf);
    } finally {
      if (prevBrowser === undefined) delete g.browser;
      else g.browser = prevBrowser;
      if (prevChrome === undefined) delete g.chrome;
      else g.chrome = prevChrome;
    }
    extensions.setState(live.id, "running", null);
  } catch (e) {
    extensions.setState(live.id, "error", "background: " + String(e));
  }

  
  const rt = ctx.api.browser.runtime as unknown as {
    onInstalled: { _listeners: Set<(d: unknown) => void> };
    onStartup: { _listeners: Set<() => void> };
  };
  try {
    if (first) {
      for (const l of rt.onInstalled._listeners) l({ reason: "install" });
    } else if (!opts?.swWake) {
      for (const l of rt.onStartup._listeners) l();
    }
  } catch {
    /* one bad listener must not break the rest */
  }
  await idbPut(db, STORE_META, BOOT_MARKER + live.id, Date.now());
}
