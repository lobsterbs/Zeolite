

export type ArgKind = "string" | "number" | "boolean" | "object" | "array" | "function" | "null" | "any";

export interface ArgSchema {
  /** Inclusive minimum argument count. */
  min: number;
  /** Inclusive maximum argument count. */
  max: number;
  
  types?: (ArgKind[] | null)[];
  /** Firefox's [minArgs, maxArgs] when the mounted shape differs. */
  ff?: [number, number];
  /** Why the mounted shape differs from Firefox's signature. */
  note?: string;
}

/** The mounted argument contract, per dotted member path. */
export const ARG_SCHEMAS: Record<string, ArgSchema> = {
  /* ---- alarms -------------------------------------------------------- */
  "alarms.create": {
    min: 1,
    max: 2,
    types: [["string", "object"], ["object"]],
    /* Firefox: create(alarmInfo) | create(name, alarmInfo) */
  },
  "alarms.get": { min: 0, max: 1, types: [["string"]] },
  "alarms.getAll": { min: 0, max: 0 },
  "alarms.clear": { min: 0, max: 1, types: [["string"]] },
  "alarms.clearAll": { min: 0, max: 0 },

  /* ---- cookies --------------------------------------------------------- */
  
  "cookies.get": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form; the call itself rejects without a usable details object" },
  "cookies.getAll": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (all cookies of the active profile)" },
  "cookies.set": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form; the call itself rejects without a usable details object" },
  "cookies.remove": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form; the call itself rejects without a usable details object" },
  "cookies.getAllCookieStores": { min: 0, max: 0 },
  "history.search": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (every page by recency); query text matches the URL because titles are not part of the store" },
  "history.getVisits": { min: 1, max: 1, types: [["object"]] },
  "history.addUrl": { min: 1, max: 1, types: [["object"]], ff: [1, 1], note: "records the visit; title/transition are accepted but not stored (no titles reach the worker)" },
  "history.deleteUrl": { min: 1, max: 1, types: [["object"]] },
  "history.deleteRange": { min: 1, max: 1, types: [["object"]] },
  "history.deleteAll": { min: 0, max: 0 },
  "topSites.get": { min: 0, max: 1, types: [["object"]] },

  /* ---- runtime --------------------------------------------------------- */
  "runtime.connect": {
    min: 0,
    max: 2,
    types: [["string", "object"], ["object"]],
    /* Firefox: connect() | connect(connectInfo) | connect(extensionId, connectInfo?) */
  },
  "runtime.getBrowserInfo": { min: 0, max: 0 },
  
  "runtime.getContexts": { min: 0, max: 0, ff: [1, 1], note: "the engine mounts the no-filter form; Firefox's ContextFilter is not accepted" },
  "runtime.getManifest": { min: 0, max: 0 },
  "runtime.getPlatformInfo": { min: 0, max: 0 },
  "runtime.getURL": { min: 1, max: 1, types: [["string"]] },
  "runtime.openOptionsPage": { min: 0, max: 0 },
  "runtime.reload": { min: 0, max: 0 },
  
  "runtime.requestUpdateCheck": { min: 0, max: 0 },
  "runtime.setUninstallURL": { min: 0, max: 1, types: [["string"]] },
  
  "runtime.sendMessage": { min: 1, max: 2, ff: [1, 3], note: "the engine does not accept Firefox's options argument" },

  /* ---- storage areas ----------------------------------------------------- */
  
  "storage.local.get": { min: 0, max: 1, types: [["null", "string", "array", "object"]] },
  "storage.local.set": { min: 1, max: 1, types: [["object"]] },
  "storage.local.remove": { min: 1, max: 1, types: [["string", "array"]] },
  "storage.local.clear": { min: 0, max: 0 },
  "storage.local.getBytesInUse": { min: 0, max: 1, types: [["null", "string", "array"]] },
  "storage.sync.get": { min: 0, max: 1, types: [["null", "string", "array", "object"]] },
  "storage.sync.set": { min: 1, max: 1, types: [["object"]] },
  "storage.sync.remove": { min: 1, max: 1, types: [["string", "array"]] },
  "storage.sync.clear": { min: 0, max: 0 },
  "storage.sync.getBytesInUse": { min: 0, max: 1, types: [["null", "string", "array"]] },
  "storage.session.get": { min: 0, max: 1, types: [["null", "string", "array", "object"]] },
  "storage.session.set": { min: 1, max: 1, types: [["object"]] },
  "storage.session.remove": { min: 1, max: 1, types: [["string", "array"]] },
  "storage.session.clear": { min: 0, max: 0 },
  "storage.session.getBytesInUse": { min: 0, max: 1, types: [["null", "string", "array"]] },
  
  "storage.session.setAccessLevel": { min: 1, max: 1, types: [["string", "object"]] },

  
  "storage.managed.get": { min: 0, max: 1, types: [["null", "string", "array", "object"]] },
  "storage.managed.set": { min: 1, max: 1, types: [["object"]] },
  "storage.managed.remove": { min: 1, max: 1, types: [["string", "array"]] },
  "storage.managed.clear": { min: 0, max: 0 },
  "storage.managed.getBytesInUse": { min: 0, max: 1, types: [["null", "string", "array"]] },

  /* ---- tabs --------------------------------------------------------------- */
  "tabs.create": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (an empty active tab)" },
  "tabs.get": { min: 1, max: 1, types: [["number"]] },
  "tabs.getCurrent": { min: 0, max: 0 },
  "tabs.query": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (all tabs visible to the extension)" },
  "tabs.remove": { min: 1, max: 1, types: [["number", "array"]] },
  "tabs.sendMessage": { min: 2, max: 3, types: [["number"], ["any"], ["object"]] },
  
  "tabs.update": { min: 0, max: 2, types: [["number", "object"], ["object"]], ff: [1, 2], note: "the engine also mounts the no-tab form" },
  
  "tabs.duplicate": { min: 1, max: 2, types: [["number"], ["object"]] },
  "tabs.highlight": { min: 1, max: 1, types: [["object"]] },
  
  "tabs.executeScript": { min: 1, max: 2, ff: [1, 3], note: "MV2-only (#519): resolves with the per-frame results array, injected-unit errors reject the promise per MDN; the omitted tabId defaults to the active tab; kinds unchecked (runtime.sendMessage precedent), shape + host-grant checked by the implementation" },
  "tabs.insertCSS": { min: 1, max: 2, ff: [1, 3], note: "MV2-only (#519): resolves void per MDN; code before file; frame targeting, allFrames and user cssOrigin reject (page world, main frame, author styles); kinds unchecked (runtime.sendMessage precedent), shape + host-grant checked by the implementation" },
  "tabs.removeCSS": { min: 1, max: 2, ff: [1, 3], note: "MV2-only (#519): resolves void per MDN, removing styles tabs.insertCSS injected; exact-content record scoped to the listener-created styles of this extension; kinds unchecked (runtime.sendMessage precedent), shape + host-grant checked by the implementation" },
  
  "action.enable": { min: 0, max: 1, types: [["number", "null"]] },
  "action.disable": { min: 0, max: 1, types: [["number", "null"]] },
  "action.isEnabled": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (details default to the global state)" },
  "action.setTitle": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (details default to the global state)" },
  "action.getTitle": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (details default to the global state)" },
  "action.setBadgeText": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (details default to the global state)" },
  "action.getBadgeText": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (details default to the global state)" },
  "action.setBadgeBackgroundColor": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (details default to the global state)" },
  "action.getBadgeBackgroundColor": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (details default to the global state)" },
  "action.setBadgeTextColor": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (details default to the global state)" },
  "action.getBadgeTextColor": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (details default to the global state)" },
  "action.setPopup": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (details default to the global state)" },
  "action.getPopup": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (details default to the global state)" },
  "action.setIcon": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (details default to the global state)" },

  
  "browserAction.enable": { min: 0, max: 1, types: [["number", "null"]] },
  "browserAction.disable": { min: 0, max: 1, types: [["number", "null"]] },
  "browserAction.isEnabled": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (details default to the global state)" },
  "browserAction.setTitle": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (details default to the global state)" },
  "browserAction.getTitle": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (details default to the global state)" },
  "browserAction.setBadgeText": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (details default to the global state)" },
  "browserAction.getBadgeText": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (details default to the global state)" },
  "browserAction.setBadgeBackgroundColor": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (details default to the global state)" },
  "browserAction.getBadgeBackgroundColor": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (details default to the global state)" },
  "browserAction.setBadgeTextColor": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (details default to the global state)" },
  "browserAction.getBadgeTextColor": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (details default to the global state)" },
  "browserAction.setPopup": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (details default to the global state)" },
  "browserAction.getPopup": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (details default to the global state)" },
  "browserAction.setIcon": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (details default to the global state)" },

  
  "pageAction.isShown": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (details default to the global state)" },
  "pageAction.show": { min: 1, max: 1, types: [["number"]] },
  "pageAction.hide": { min: 1, max: 1, types: [["number"]] },
  "pageAction.setTitle": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (details default to the global state)" },
  "pageAction.getTitle": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (details default to the global state)" },
  "pageAction.setPopup": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (details default to the global state)" },
  "pageAction.getPopup": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (details default to the global state)" },
  "pageAction.setIcon": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (details default to the global state)" },

  
  "extension.getURL": { min: 1, max: 1, types: [["string"]] },
  "extension.getBackgroundPage": { min: 0, max: 0 },
  "extension.isAllowedFileSchemeAccess": { min: 0, max: 0 },
  "extension.isAllowedIncognitoAccess": { min: 0, max: 0 },
  "extension.getViews": { min: 0, max: 1, types: [["object"]], note: "the engine accepts Firefox's properties filter and ignores it (no live page views)" },

  /* ---- bookmarks ------------------------------------------------------- */
  
  "bookmarks.create": { min: 1, max: 1, types: [["object"]] },
  "bookmarks.get": { min: 1, max: 1, types: [["string", "array"]] },
  "bookmarks.getChildren": { min: 1, max: 1, types: [["string"]] },
  "bookmarks.getRecent": { min: 1, max: 1, types: [["number"]] },
  "bookmarks.getTree": { min: 0, max: 0 },
  "bookmarks.getSubTree": { min: 1, max: 1, types: [["string"]] },
  "bookmarks.search": { min: 1, max: 1, types: [["string", "object"]] },
  "bookmarks.move": { min: 2, max: 2, types: [["string"], ["object"]] },
  "bookmarks.update": { min: 2, max: 2, types: [["string"], ["object"]] },
  "bookmarks.remove": { min: 1, max: 1, types: [["string"]] },
  "bookmarks.removeTree": { min: 1, max: 1, types: [["string"]] },

  /* ---- browsingData ------------------------------------------------------ */
  
  "browsingData.remove": { min: 2, max: 2, types: [["object"], ["object"]] },
  "browsingData.settings": { min: 0, max: 0 },
  "browsingData.removeAppcache": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine mounts the no-arg form; the call itself rejects (no appcache store exists in this engine)" },
  "browsingData.removeCache": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (defaults to every origin)" },
  "browsingData.removeCookies": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (defaults to every origin)" },
  "browsingData.removeDownloads": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (defaults to every origin)" },
  "browsingData.removeIndexedDB": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (defaults to every origin)" },
  "browsingData.removeFileSystems": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine mounts the no-arg form; the call itself rejects (no FileSystem store exists in this engine)" },
  "browsingData.removeFormData": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine mounts the no-arg form; the call itself rejects (host-browser-owned data type)" },
  "browsingData.removeHistory": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "really clears the engine visit store (#520): origins scopes the clear (excludeOrigins honored through the shared validation) and since filters per-URL by visit times, whole store otherwise" },
  "browsingData.removeLocalStorage": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine mounts the no-arg form; the call itself rejects (host-browser-owned data type)" },
  "browsingData.removePasswords": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine mounts the no-arg form; the call itself rejects (host-browser-owned data type)" },
  "browsingData.removePluginData": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine mounts the no-arg form; the call itself rejects (host-browser-owned data type)" },
  
  "browsingData.removeWebSQL": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine mounts the no-arg form; the call itself rejects (no WebSQL store exists in this engine)" },
  "browsingData.removeServiceWorkers": { min: 0, max: 0 },

  /* ---- contextMenus / menus ---------------------------------------------- */
  
  "contextMenus.create": { min: 0, max: 1, types: [["object"]], ff: [1, 2], note: "the engine also mounts the no-arg form; the generic argument contract resolves one trailing function beyond the maximum as the response callback (impl-return fires it async)" },
  "contextMenus.update": { min: 0, max: 2, types: [["string", "number"], ["object"]], ff: [2, 2], note: "the engine also mounts the no-props form" },
  "contextMenus.remove": { min: 1, max: 1, types: [["string", "number"]] },
  "contextMenus.removeAll": { min: 0, max: 0 },
  "menus.create": { min: 0, max: 1, types: [["object"]], ff: [1, 2], note: "the engine also mounts the no-arg form; the generic argument contract resolves one trailing function beyond the maximum as the response callback (impl-return fires it async)" },
  "menus.update": { min: 0, max: 2, types: [["string", "number"], ["object"]], ff: [2, 2], note: "the engine also mounts the no-props form" },
  "menus.remove": { min: 1, max: 1, types: [["string", "number"]] },
  "menus.removeAll": { min: 0, max: 0 },

  /* ---- declarativeNetRequest ----------------------------------------------- */
  "declarativeNetRequest.updateDynamicRules": { min: 1, max: 1, types: [["object"]] },
  "declarativeNetRequest.getDynamicRules": { min: 0, max: 0 },
  "declarativeNetRequest.updateSessionRules": { min: 1, max: 1, types: [["object"]] },
  "declarativeNetRequest.getSessionRules": { min: 0, max: 0 },
  "declarativeNetRequest.updateEnabledRulesets": { min: 1, max: 1, types: [["object"]] },
  "declarativeNetRequest.getEnabledRulesets": { min: 0, max: 0 },
  "declarativeNetRequest.getAvailableStaticRuleCount": { min: 0, max: 0 },
  "declarativeNetRequest.getMatchedRules": { min: 0, max: 0 },
  
  "declarativeNetRequest.isRegexSupported": { min: 1, max: 2, types: [["string"], ["boolean"]], ff: [1, 1], note: "the engine also accepts Chrome's isCaseSensitive argument and ignores it" },
  "declarativeNetRequest.getDisabledRuleIds": { min: 1, max: 1, types: [["object"]] },
  "declarativeNetRequest.updateStaticRules": { min: 1, max: 1, types: [["object"]] },
  "declarativeNetRequest.testMatchOutcome": { min: 1, max: 2, types: [["object"], ["object"]] },

  /* ---- downloads ------------------------------------------------------------ */
  "downloads.download": { min: 1, max: 1, types: [["object"]] },
  "downloads.search": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (every handoff of this extension)" },
  "downloads.erase": { min: 0, max: 1, types: [["object"]], ff: [0, 1], note: "erases this extension own TERMINAL handoff records (ascending ids, memory + store row); active handoffs stay tracked; query filters: id, limit" },

  /* ---- i18n ------------------------------------------------------------------ */
  "i18n.getAcceptLanguages": { min: 0, max: 0 },
  "i18n.getMessage": { min: 1, max: 2, types: [["string"], ["any"]] },
  "i18n.getPreferredSystemLanguages": { min: 0, max: 0 },
  "i18n.getUILanguage": { min: 0, max: 0 },

  /* ---- identity ---------------------------------------------------------- */
  
  "identity.getRedirectURL": { min: 0, max: 1, types: [["string"]] },

  /* ---- management --------------------------------------------------------------- */
  "management.getSelf": { min: 0, max: 0 },
  "management.get": { min: 1, max: 1, types: [["string"]] },
  "management.getAll": { min: 0, max: 0 },
  "management.setEnabled": { min: 2, max: 2, types: [["string"], ["boolean"]] },
  
  "management.uninstall": { min: 1, max: 1, types: [["string"]] },
  "management.uninstallSelf": { min: 0, max: 0 },

  /* ---- notifications --------------------------------------------------------------- */
  "notifications.create": { min: 0, max: 2, types: [["string", "object"], ["object"]], ff: [1, 2], note: "the engine also mounts the no-arg form; the call itself rejects without a usable options object" },
  "notifications.update": { min: 2, max: 2, types: [["string"], ["object"]] },
  "notifications.clear": { min: 1, max: 1, types: [["string"]] },
  "notifications.getAll": { min: 0, max: 0 },
  "notifications.getPermissionLevel": { min: 0, max: 0 },

  /* ---- permissions -------------------------------------------------------------------- */
  "permissions.contains": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (an empty permission set)" },
  "permissions.getAll": { min: 0, max: 0 },
  "permissions.request": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (an empty permission set)" },
  "permissions.remove": { min: 0, max: 1, types: [["object"]], ff: [1, 1], note: "the engine also mounts the no-arg form (an empty permission set)" },

  /* ---- scripting ------------------------------------------------------------------------ */
  "scripting.executeScript": { min: 1, max: 1, types: [["object"]] },
  "scripting.insertCSS": { min: 1, max: 1, types: [["object"]] },
  "scripting.removeCSS": { min: 1, max: 1, types: [["object"]] },

  /* ---- windows ----------------------------------------------------------------------------- */
  "windows.get": { min: 1, max: 2, types: [["number"], ["object"]] },
  "windows.getCurrent": { min: 0, max: 1, types: [["object"]] },
  "windows.getLastFocused": { min: 0, max: 1, types: [["object"]] },
  "windows.getAll": { min: 0, max: 1, types: [["object"]] },
};


export function argKindOf(v: unknown): ArgKind {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v as ArgKind;
}


export interface ResolvedCallArgs {
  /** The effective argument vector the implementation receives. */
  args: unknown[];
  
  callback?: (value?: unknown) => void;
}


export function resolveCallArgs(schema: ArgSchema, raw: unknown[]): ResolvedCallArgs {
  let end = raw.length;
  while (end > schema.min && raw[end - 1] === undefined) end--;
  let callback: ((value?: unknown) => void) | undefined;
  if (end === schema.max + 1 && typeof raw[end - 1] === "function") {
    callback = raw[end - 1] as (value?: unknown) => void;
    end--;
  }
  if (end === raw.length) return { args: raw };
  return { args: raw.slice(0, end), callback };
}


export function validateArgs(path: string, schema: ArgSchema, args: unknown[]): void {
  const eff = resolveCallArgs(schema, args).args;
  if (eff.length < schema.min) {
    throw new TypeError(`zeolite: ${path}: expected at least ${schema.min} argument(s), got ${eff.length}`);
  }
  if (eff.length > schema.max) {
    throw new TypeError(`zeolite: ${path}: expected at most ${schema.max} argument(s), got ${eff.length}`);
  }
  const types = schema.types;
  if (!types) return;
  for (let i = 0; i < eff.length && i < types.length; i++) {
    const allowed = types[i];
    if (!allowed || allowed.includes("any")) continue;
    
    if (eff[i] === undefined && i >= schema.min) continue;
    const kind = argKindOf(eff[i]);
    if (!allowed.includes(kind)) {
      throw new TypeError(`zeolite: ${path}: argument ${i + 1} must be ${allowed.join(" | ")}, got ${kind}`);
    }
  }
}


export function installArgValidation(api: Record<string, unknown>): void {
  for (const [path, schema] of Object.entries(ARG_SCHEMAS)) {
    const parts = path.split(".");
    let parent: Record<string, unknown> | undefined = api;
    for (let i = 0; i < parts.length - 1; i++) {
      const next = parent?.[parts[i]];
      if (typeof next !== "object" || next === null) {
        parent = undefined;
        break;
      }
      parent = next as Record<string, unknown>;
    }
    if (!parent) continue;
    const key = parts[parts.length - 1];
    const fn = parent[key];
    if (typeof fn !== "function") continue;
    parent[key] = (...args: unknown[]): unknown => {
      const { args: call, callback } = resolveCallArgs(schema, args);
      validateArgs(path, schema, call);
      const result = (fn as (...a: unknown[]) => unknown).apply(parent, call);
      if (!callback) return result;
      
      Promise.resolve(result).then(
        (value) => {
          queueMicrotask(() => {
            if (value === undefined) callback();
            else callback(value);
          });
        },
        () => {
          queueMicrotask(() => callback());
        },
      );
      return result;
    };
  }
}
