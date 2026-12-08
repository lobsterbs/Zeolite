

import { MESSENGER, getExtensionContext } from "./context";
import { DEVTOOLS } from "./devtools";
import type { ExtensionRecord } from "./types";

export const PAGE_APIS = new Set([
  "runtime",
  "storage",
  "cookies",
  "downloads",
  "notifications",
  "contextMenus",
  "menus",
  "action",
  "browserAction",
  "pageAction",
  
  "devtools",
]);

export interface ExtPageCall {
  path?: unknown;
  args?: unknown;
}

function msgOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}


export function pageCallList(rec: ExtensionRecord, isDevtoolsPage = false): string[] {
  const calls: string[] = ["runtime.getManifest", "runtime.sendMessage"];
  if (rec.permissions.includes("storage")) {
    for (const area of ["local", "sync", "session"]) {
      for (const op of ["get", "set", "remove", "clear", "getBytesInUse"]) {
        calls.push("storage." + area + "." + op);
      }
    }
  }
  if (rec.permissions.includes("cookies")) {
    for (const op of ["get", "getAll", "set", "remove"]) calls.push("cookies." + op);
  }
  for (const op of ["download", "search"]) calls.push("downloads." + op);
  if (rec.permissions.includes("notifications")) {
    for (const op of ["create", "update", "clear", "getAll"]) calls.push("notifications." + op);
  }
  for (const ns of ["contextMenus", "menus"]) {
    for (const op of ["create", "update", "remove", "removeAll"]) calls.push(ns + "." + op);
  }
  
  const actionKindOf = rec.action?.kind;
  if (actionKindOf === "page_action") {
    for (const op of ["isShown", "show", "hide", "getTitle", "setTitle", "getPopup", "setPopup", "setIcon"]) {
      calls.push("pageAction." + op);
    }
  } else if (actionKindOf === "browser_action") {
    for (const op of [
      "isEnabled", "enable", "disable", "getTitle", "setTitle", "getBadgeText", "setBadgeText",
      "getBadgeBackgroundColor", "setBadgeBackgroundColor", "getBadgeTextColor", "setBadgeTextColor",
      "getPopup", "setPopup", "setIcon",
    ]) {
      calls.push("browserAction." + op);
    }
  } else if (actionKindOf === "action") {
    for (const op of [
      "isEnabled", "enable", "disable", "getTitle", "setTitle", "getBadgeText", "setBadgeText",
      "getBadgeBackgroundColor", "setBadgeBackgroundColor", "getBadgeTextColor", "setBadgeTextColor",
      "getPopup", "setPopup", "setIcon",
    ]) {
      calls.push("action." + op);
    }
  }
  if (isDevtoolsPage) {
    
    calls.push("devtools.inspectedWindow.eval", "devtools.inspectedWindow.reload", "devtools.panels.create");
  }
  return calls;
}


export function pageNamespaceList(rec: ExtensionRecord): string[] {
  const ns: string[] = [];
  if (rec.manifestVersion === 2) ns.push("extension");
  if (rec.permissions.includes("webRequest")) ns.push("webRequest");
  return ns;
}

export async function handleExtPageCall(
  rec: ExtensionRecord,
  senderUrl: string | null,
  call: ExtPageCall,
  senderClientId?: string,
): Promise<{ ok: boolean; response?: unknown; error?: string }> {
  const rawPath = Array.isArray(call.path) ? call.path : null;
  if (!rawPath || rawPath.length === 0 || rawPath.some((s) => typeof s !== "string")) {
    return { ok: false, error: "bad call path" };
  }
  const path = rawPath as string[];
  const args = Array.isArray(call.args) ? call.args : [];
  if (!PAGE_APIS.has(path[0] ?? "")) {
    return { ok: false, error: "api not available to extension pages: " + path[0] };
  }
  for (const seg of path) {
    if (seg.startsWith("on")) {
      return { ok: false, error: "events are not delivered to extension pages" };
    }
    if (seg === "connect") {
      return { ok: false, error: "ports are not supported in extension pages" };
    }
  }
  if (path[0] === "devtools") {
    
    return DEVTOOLS.handleDevtoolsCall(rec, senderClientId, path, args);
  }
  if (path[0] === "runtime" && path[1] === "sendMessage") {
    try {
      const reply = await MESSENGER.sendMessage(rec.id, {
        extensionId: rec.id,
        id: rec.id,
        context: "extension-page",
        
        url: null,
      }, args[0]);
      return { ok: true, response: reply };
    } catch (err) {
      return { ok: false, error: msgOf(err) };
    }
  }
  const ctx = await getExtensionContext(rec);
  let node: unknown = ctx.api.browser;
  for (const seg of path) {
    if (typeof node !== "object" || node === null) {
      return { ok: false, error: "no such api: " + path.join(".") };
    }
    node = (node as Record<string, unknown>)[seg];
  }
  if (typeof node !== "function") {
    return { ok: false, error: "no such api: " + path.join(".") };
  }
  try {
    const response = await (node as (...a: unknown[]) => unknown)(...args);
    return { ok: true, response };
  } catch (err) {
    return { ok: false, error: msgOf(err) };
  }
}
