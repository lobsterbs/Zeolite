

export interface InventoryMember {
  name: string;
  kind: "method" | "event" | "constant";
}

export interface InventoryNamespace {
  name: string;
  members: InventoryMember[];
}

export function isEventObject(v: unknown): boolean {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return typeof o.addListener === "function" && typeof o.removeListener === "function" && typeof o.hasListener === "function";
}


export function buildInventory(api: Record<string, unknown>): InventoryNamespace[] {
  const out: InventoryNamespace[] = [];
  for (const nsName of Object.keys(api).sort()) {
    const ns = api[nsName];
    if (typeof ns !== "object" || ns === null) {
      out.push({ name: nsName, members: [{ name: String(nsName), kind: "constant" }] });
      continue;
    }
    const members: InventoryMember[] = [];
    for (const m of Object.keys(ns as Record<string, unknown>).sort()) {
      const v = (ns as Record<string, unknown>)[m];
      members.push({
        name: m,
        kind: typeof v === "function" ? "method" : isEventObject(v) ? "event" : "constant",
      });
    }
    out.push({ name: nsName, members });
  }
  return out;
}


export const NAMESPACE_COMPAT: Record<string, string[]> = {
  action: ["action.* / browserAction.* / pageAction.*"],
  alarms: ["alarms.*"],
  bookmarks: ["bookmarks.*"],
  browserAction: ["action.* / browserAction.* / pageAction.*"],
  browsingData: ["browsingData.*"],
  cookies: ["cookies.*"],
  contextMenus: ["contextMenus.*"],
  declarativeNetRequest: ["declarativeNetRequest.*"],
  downloads: ["downloads.*"],
  extension: ["chrome.extension (MV2)"],
  history: ["history.*"],
  i18n: ["chrome.i18n"],
  identity: ["identity.*"],
  management: ["management.*"],
  menus: ["contextMenus.*"],
  notifications: ["notifications.*"],
  pageAction: ["action.* / browserAction.* / pageAction.*"],
  permissions: ["permissions.contains", "permissions.getAll", "permissions.request", "permissions.remove", "permissions.onAdded/onRemoved"],
  runtime: [
    "runtime.id", "runtime.getManifest", "runtime.sendMessage", "runtime.onMessage",
    "runtime.connect", "runtime.onConnect", "runtime.lastError", "runtime.onInstalled",
    "runtime.onStartup", "runtime.onMessageExternal", "runtime.onConnectExternal",
    "runtime.openOptionsPage", "runtime.reload", "runtime.getPlatformInfo",
    "runtime.getBrowserInfo",
  ],
  scripting: ["browser.scripting"],
  storage: ["storage.local", "storage.sync", "storage.session", "storage.onChanged"],
  tabs: ["tabs.*", "tabs.sendMessage", "tabs.getCurrent"],
  topSites: ["topSites.*"],
  webNavigation: ["webNavigation.onCommitted", "webNavigation.onBeforeNavigate/onCompleted", "webNavigation.onDOMContentLoaded"],
  webRequest: ["webRequest.*"],
  windows: ["windows.*"],
};
