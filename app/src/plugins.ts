

import { DIAG } from "./diag";
import { REGISTRY } from "./plugins/registry";
import { boundModuleHooks } from "./modules/bind";



export interface RequestCtx {
  /** Real destination URL. */
  url: string;
  /** Mutable header map (applied only if returned). */
  headers: Record<string, string>;
}

export interface ResponseCtx {
  url: string;
  status: number;
  headers: Record<string, string>;
}

export interface PluginHooks {
  onRequest?: (ctx: RequestCtx) => { headers?: Record<string, string> } | void;
  onResponse?: (ctx: ResponseCtx) => void;
}

/** Siteconfig plugin names use a narrow identifier grammar. */
export function pluginNameOk(name: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(name);
}

const hooksByName = new Map<string, PluginHooks | null>();
const warnedUnknown = new Set<string>();


export function loadPlugin(name: string): Promise<PluginHooks | null> {
  if (!pluginNameOk(name)) return Promise.resolve(null);
  
  const moduleHooks = boundModuleHooks(name);
  if (moduleHooks !== undefined) return Promise.resolve(moduleHooks);
  if (hooksByName.has(name)) return Promise.resolve(hooksByName.get(name) ?? null);
  let hooks: PluginHooks | null = null;
  const register = REGISTRY[name];
  if (register) {
    const h: PluginHooks = {};
    try {
      register(h);
      hooks = h;
    } catch (err) {
      DIAG.emit({
        category: "RUNTIME",
        cause: "failure",
        severity: "warning",
        message: "plugin failed to register: " + name,
        technicalReason: String(err),
      });
      hooks = null;
    }
  } else if (!warnedUnknown.has(name)) {
    warnedUnknown.add(name);
    DIAG.emit({
      category: "UNSUPPORTED",
      cause: "unsupported",
      severity: "warning",
      message: "site plugin is not in the build registry: " + name,
    });
  }
  hooksByName.set(name, hooks);
  return Promise.resolve(hooks);
}


async function hooksFor(names: string[] | undefined): Promise<PluginHooks[]> {
  if (!names?.length) return [];
  const hooks = await Promise.all(names.map(loadPlugin));
  return hooks.filter((h): h is PluginHooks => h !== null);
}


export async function applyOnRequest(
  names: string[] | undefined,
  url: string,
  headers: Headers,
): Promise<void> {
  const all = await hooksFor(names);
  for (const h of all) {
    if (!h.onRequest) continue;
    try {
      const flat: Record<string, string> = {};
      headers.forEach((v, k) => (flat[k] = v));
      const out = h.onRequest({ url, headers: flat });
      if (out?.headers) {
        for (const [k, v] of Object.entries(out.headers)) headers.set(k, v);
      }
    } catch { /* plugin errors are non-fatal */ }
  }
}


export async function applyOnResponse(
  names: string[] | undefined,
  url: string,
  status: number,
  headers: Headers,
): Promise<void> {
  const all = await hooksFor(names);
  if (!all.length) return;
  const flat: Record<string, string> = {};
  headers.forEach((v, k) => (flat[k] = v));
  for (const h of all) {
    if (!h.onResponse) continue;
    try {
      h.onResponse({ url, status, headers: flat });
    } catch { /* plugin errors are non-fatal */ }
  }
}
