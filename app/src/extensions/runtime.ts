

import type { ExtensionRecord, ExtensionId } from "./types";
import { extensionUrl } from "./origin";
import { TABS, tabView, changeView } from "./tabs";
import type { TabsEvent } from "./tabs";
import { SCRIPTING } from "./scripting";
import type { ScriptingInjection } from "./scripting";
import { WEBNAV, navigationFilterPredicate } from "./webnavigation";
import type { NavigationCommitted, NavigationKind, NavigationUrlFilter } from "./webnavigation";
import { WEBREQ } from "./webrequest";
import type { WrKind } from "./webrequest";
import { MENUS } from "./contextmenus";
import { ACTION } from "./action";
import type { ActionKind, ActionClickedListener } from "./action";
import { DOWNLOADS } from "./downloads";
import type { DownloadCreatedListener, DownloadErasedListener } from "./downloads";
import { NOTIFY } from "./notifications";
import type {
  NotificationClickedListener,
  NotificationClosedListener,
  ButtonClickedListener,
} from "./notifications";
import { cookiesGet, cookiesGetAll, cookiesSet, cookiesRemove, cookiesGetAllCookieStores, onCookieChanged } from "./cookies";
import { HISTORY } from "./history";
import type { HistoryItem, HistoryChange } from "./history";
import type { CookieChangeListener } from "./cookies";
import { hostPatternsMatch } from "./permissions";
import { isApiDetached } from "./apis";
import { installArgValidation } from "./arg-schemas";
import { PERMS } from "./advanced-permissions";
import type { ApiPermissions, PermListener } from "./advanced-permissions";
import { makeManagedArea, setSessionAccessLevel, SYNC_MAX_ITEMS, SYNC_MAX_WRITE_OPERATIONS_PER_HOUR, SYNC_MAX_WRITE_OPERATIONS_PER_MINUTE, SYNC_QUOTA_BYTES, SYNC_QUOTA_BYTES_PER_ITEM } from "./storage";
import { setUninstallUrlOf } from "./uninstall-url";
import type { ExtensionStorageArea, StorageValue } from "./storage";
import type { ExtensionMessenger, MessageListener, ConnectListener, MessageSender, ExtensionPort } from "./messaging";
import { ALARMS } from "./alarms";
import type { Alarm, AlarmCreateInfo } from "./alarms";
import { BOOKMARKS } from "./bookmarks";
import type {
  BookmarkChangedListener,
  BookmarkCreateDetails,
  BookmarkCreatedListener,
  BookmarkMoveDestination,
  BookmarkMovedListener,
  BookmarkRemovedListener,
  BookmarkSearchQuery,
  BookmarkUpdateChanges,
} from "./bookmarks";
import {
  DNR,
  DYNAMIC_RULESET_ID,
  GUARANTEED_MINIMUM_STATIC_RULES,
  MAX_NUMBER_OF_DISABLED_STATIC_RULES,
  MAX_NUMBER_OF_DYNAMIC_AND_SESSION_RULES,
  MAX_NUMBER_OF_DYNAMIC_RULES,
  MAX_NUMBER_OF_ENABLED_STATIC_RULESETS,
  MAX_NUMBER_OF_REGEX_RULES,
  MAX_NUMBER_OF_SESSION_RULES,
  MAX_NUMBER_OF_STATIC_RULESETS,
  SESSION_RULESET_ID,
  type DnrMatchedRule,
} from "./dnr";
import { MGMT, infoOf } from "./management";
import type { MgmtListener } from "./management";
import type { ExtensionManager } from "./manager";
import { bootEnabled, bootExtension, idleTerminate, backgroundIsServiceWorker, registerSuspendEvent } from "./background";
import { browsingDataRemoveCache, browsingDataRemoveCookies, browsingDataRemoveDownloads, browsingDataRemoveIndexedDB, browsingDataRemoveServiceWorkers, browsingDataSettings, browsingDataUnreachable, keptOrigins, type BrowsingDataOptions } from "./browsingdata";
import { chromeApi } from "./chrome";
import { identityNs } from "./identity";
import { extPageOpenUrl, pageClientsOf } from "./serve";
import { makeI18nNs, substituteManifestStrings } from "./i18n";
import type { I18nResolved } from "./i18n";

export interface EventNamespace<L> {
  addListener(l: L): void;
  removeListener(l: L): void;
  hasListener(l: L): boolean;
}

export function makeEvent<L>(): EventNamespace<L> & { _listeners: Set<L> } {
  const listeners = new Set<L>();
  return {
    addListener: (l: L) => listeners.add(l),
    removeListener: (l: L) => listeners.delete(l),
    hasListener: (l: L) => listeners.has(l),
    _listeners: listeners,
  };
}

export interface ApiDeps {
  messenger: ExtensionMessenger;
  storage: { local: ExtensionStorageArea; sync: ExtensionStorageArea; session: ExtensionStorageArea };
  
  
  i18n?: I18nResolved;
  manager?: ExtensionManager;
}


function chromePortShape(p: ExtensionPort): {
  name: string;
  sender: MessageSender;
  postMessage(m: unknown): void;
  disconnect(): void;
  onMessage: { addListener(l: (m: unknown) => void): void; removeListener(l: (m: unknown) => void): void; hasListener(l: (m: unknown) => void): boolean };
  onDisconnect: { addListener(l: () => void): void; removeListener(l: () => void): void; hasListener(l: () => void): boolean };
} {
  const msg: ((m: unknown) => void)[] = [];
  const disc: (() => void)[] = [];
  p.onMessage((m) => {
    for (const l of msg) l(m);
  });
  p.onDisconnect(() => {
    for (const l of disc) l();
  });
  return {
    name: p.name,
    sender: p.sender,
    postMessage: (m: unknown) => p.postMessage(m),
    disconnect: () => p.disconnect(),
    onMessage: {
      addListener: (l) => msg.push(l),
      removeListener: (l) => {
        const i = msg.indexOf(l);
        if (i >= 0) msg.splice(i, 1);
      },
      hasListener: (l) => msg.includes(l),
    },
    onDisconnect: {
      addListener: (l) => disc.push(l),
      removeListener: (l) => {
        const i = disc.indexOf(l);
        if (i >= 0) disc.splice(i, 1);
      },
      hasListener: (l) => disc.includes(l),
    },
  };
}

function wrapArea(area: ExtensionStorageArea): Record<string, unknown> {
  return {
    get: (keys?: string | string[] | Record<string, StorageValue> | null) => area.get(keys),
    set: (items: Record<string, unknown>) => area.set(items),
    remove: (keys: string | string[]) => area.remove(keys),
    clear: () => area.clear(),
    getBytesInUse: (keys?: string | string[]) => area.getBytesInUse(keys),
  };
}

/* ---- tabs / windows event plumbing -------------------------------- */


function tabsEventArgs(
  ext: ExtensionRecord,
  kind: "created" | "updated" | "activated" | "removed",
  ev: TabsEvent
): unknown[] | null {
  switch (ev.type) {
    case "created":
      return kind === "created" ? [tabView(ext, ev.tab)] : null;
    case "updated":
      return kind === "updated" ? [ev.tabId, changeView(ext, ev.change, ev.tab.url), tabView(ext, ev.tab)] : null;
    case "activated":
      return kind === "activated" ? [{ tabId: ev.tabId, windowId: ev.windowId }] : null;
    case "removed":
      return kind === "removed" ? [ev.tabId, { windowId: ev.windowId, isWindowClosing: false }] : null;
  }
}

function makeTabsEvent(
  ext: ExtensionRecord,
  kind: "created" | "updated" | "activated" | "removed"
): EventNamespace<(...args: unknown[]) => void> {
  const offs = new Map<unknown, () => void>();
  return {
    addListener: (l) => {
      if (offs.has(l)) return;
      offs.set(l, TABS.subscribe((ev) => {
        const args = tabsEventArgs(ext, kind, ev);
        if (!args) return;
        
        if (kind === "updated" && args[1] && typeof args[1] === "object" && Object.keys(args[1]).length === 0) return;
        try {
          l(...args);
        } catch {
          /* a broken listener is the extension's own problem */
        }
      }));
    },
    removeListener: (l) => {
      offs.get(l)?.();
      offs.delete(l);
    },
    hasListener: (l) => offs.has(l),
  };
}


function makeWebNavEvent(
  ext: ExtensionRecord,
  kind: NavigationKind,
): {
  addListener: (l: (info: NavigationCommitted) => void, filter?: { urls?: unknown } & NavigationUrlFilter) => void;
  removeListener: (l: (info: NavigationCommitted) => void) => void;
  hasListener: (l: (info: NavigationCommitted) => void) => boolean;
} {
  const offs = new Map<unknown, () => void>();
  return {
    addListener: (l, filter) => {
      if (offs.has(l)) return;
      const wrapped = (info: NavigationCommitted): void => {
        if (!ext.permissions.includes("webNavigation")) return;
        try {
          l(info);
        } catch {
          /* a broken listener is the extension's own problem */
        }
      };
      const urls = (Array.isArray(filter?.urls) ? filter!.urls : []).map(String);
      const rich: NavigationUrlFilter = {};
      let hasRich = false;
      for (const k of [
        "urlMatches",
        "originAndPathMatches",
        "urlPrefix",
        "urlSuffix",
        "urlContains",
        "hostEquals",
        "queryEquals",
        "ports",
      ] as const) {
        const v = filter?.[k];
        if (v !== undefined) {
          rich[k] = v as never;
          hasRich = true;
        }
      }
      if (hasRich && urls.length > 0) {
        offs.set(l, WEBNAV.subscribeKindAnd(kind, wrapped, urls, navigationFilterPredicate(rich)));
      } else if (hasRich) {
        offs.set(l, WEBNAV.subscribeKind(kind, wrapped, rich));
      } else {
        offs.set(l, WEBNAV.subscribeKind(kind, wrapped, urls.length > 0 ? urls : undefined));
      }
    },
    removeListener: (l) => {
      offs.get(l)?.();
      offs.delete(l);
    },
    hasListener: (l) => offs.has(l),
  };
}

function makeMenusEvent(extId: ExtensionId): EventNamespace<(info: unknown, tab: unknown) => void> {
  const offs = new Map<unknown, () => void>();
  return {
    addListener: (l) => {
      if (offs.has(l)) return;
      offs.set(l, MENUS.onClicked(extId, (info, tab) => {
        try {
          l(info, tab);
        } catch {
          /* a broken listener is the extension's own problem */
        }
      }));
    },
    removeListener: (l) => {
      offs.get(l)?.();
      offs.delete(l);
    },
    hasListener: (l) => offs.has(l),
  };
}


function makeDownloadsEvent(extId: ExtensionId): EventNamespace<(delta: unknown) => void> {
  const offs = new Map<unknown, () => void>();
  return {
    addListener: (l) => {
      if (offs.has(l)) return;
      offs.set(l, DOWNLOADS.onChanged(extId, (delta) => {
        try {
          l(delta);
        } catch {
          /* a broken listener is the extension's own problem */
        }
      }));
    },
    removeListener: (l) => {
      offs.get(l)?.();
      offs.delete(l);
    },
    hasListener: (l) => offs.has(l),
  };
}


function hostOs(ua: string): string {
  if (/Android/i.test(ua)) return "android";
  if (/CrOS/i.test(ua)) return "cros";
  if (/OpenBSD|FreeBSD/i.test(ua)) return "openbsd";
  if (/Macintosh|Mac OS X/i.test(ua)) return "mac";
  if (/Windows/i.test(ua)) return "win";
  if (/Linux|X11/i.test(ua)) return "linux";
  return "unknown";
}

function hostPlatformInfo(): { os: string; arch: string } {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  const arch = /arm|aarch/i.test(ua) ? "arm" : /x86_64|x64|WOW64/i.test(ua) ? "x86-64" : "x86-32";
  return { os: hostOs(ua), arch };
}

function hostBrowserInfo(): { name: string; version: string } {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  const brand = ua.includes("Firefox")
    ? "Firefox"
    : ua.includes("Edg/")
      ? "Edge"
      : ua.includes("OPR/")
        ? "Opera"
        : ua.includes("Chrome/")
          ? "Chrome"
          : "unknown";
  const m = /(Firefox|Edg|OPR|Chrome)[/]([0-9.]+)/.exec(ua);
  return { name: brand, version: m ? m[1] : "" };
}


function legacyInjectCall(
  kind: "js" | "css" | "rmcss",
  a: unknown,
  b?: unknown,
): { tabId?: number; details: { code?: string; file?: string }; callback?: (value?: unknown) => void } {
  let tabId: number | undefined;
  let rawDetails: unknown;
  let callback: ((value?: unknown) => void) | undefined;
  if (typeof a === "number") {
    tabId = a;
    rawDetails = b;
    if (typeof b === "function" || (b !== undefined && typeof b !== "object")) {
      throw new TypeError("zeolite: tabs script injection requires a details object");
    }
  } else {
    rawDetails = a;
    if (typeof b === "function") callback = b as (value?: unknown) => void;
    else if (b !== undefined) {
      throw new TypeError("zeolite: tabs script injection: the second argument must be the details object or a callback");
    }
  }
  if (rawDetails === null || typeof rawDetails !== "object" || Array.isArray(rawDetails)) {
    throw new TypeError("zeolite: tabs script injection requires a details object");
  }
  const d = rawDetails as Record<string, unknown>;
  const out: { code?: string; file?: string } = {};
  if (d.code !== undefined) {
    if (typeof d.code !== "string") throw new TypeError("zeolite: tabs script injection: code must be a string");
    out.code = d.code;
  }
  if (d.file !== undefined) {
    if (typeof d.file !== "string") throw new TypeError("zeolite: tabs script injection: file must be a string");
    out.file = d.file;
  }
  if (out.code === undefined && out.file === undefined) {
    throw new Error(
      "zeolite: tabs." + (kind === "js" ? "executeScript" : kind === "css" ? "insertCSS" : "removeCSS") + " requires code or file",
    );
  }
  if (d.frameId !== undefined && d.frameId !== 0) {
    throw new Error("zeolite: frame targeting is not supported (injected code runs in the page world, main frame only)");
  }
  if (d.allFrames === true) {
    throw new Error("zeolite: allFrames is not supported (injected code runs in the page world, main frame only)");
  }
  if (d.runAt !== undefined && d.runAt !== "document_start" && d.runAt !== "document_end" && d.runAt !== "document_idle") {
    throw new Error("zeolite: tabs script injection: runAt must be document_start, document_end or document_idle");
  }
  if (kind !== "js" && d.cssOrigin !== undefined && d.cssOrigin !== "author") {
    throw new Error("zeolite: cssOrigin '" + String(d.cssOrigin) + "' is not available (the page listener injects author styles only)");
  }
  
  return { tabId, details: out, callback };
}


function finishLegacyInject<T>(p: Promise<T>, callback?: (value?: unknown) => void): Promise<T> {
  if (callback) {
    Promise.resolve(p).then(
      (v) => queueMicrotask(() => {
        if (v === undefined) callback();
        else callback(v);
      }),
      () => queueMicrotask(() => callback()),
    );
  }
  return p;
}
export function buildApi(
  ext: ExtensionRecord,
  sender: MessageSender,
  deps: ApiDeps
): { browser: Record<string, unknown>; chrome: Record<string, unknown> } {
  
  const offs = new Map<unknown, () => void>();
  function bridged<L>(reg: (l: L) => () => void): EventNamespace<L> {
    return {
      addListener: (l: L) => {
        if (offs.has(l)) return;
        offs.set(l, reg(l));
      },
      removeListener: (l: L) => {
        offs.get(l)?.();
        offs.delete(l);
      },
      hasListener: (l: L) => offs.has(l),
    };
  }
  
  const onSuspendEvent = makeEvent<() => void>();
  if (sender.context === "background" && backgroundIsServiceWorker(ext)) {
    registerSuspendEvent(ext.id, onSuspendEvent);
  }
  
  const i18nRes: I18nResolved =
    deps.i18n ?? {
      locale: typeof ext.manifest.default_locale === "string" ? ext.manifest.default_locale : "en",
      messages: {},
    };
  const runtime = {
    id: ext.id,
    
    getManifest: (): Record<string, unknown> =>
      substituteManifestStrings(JSON.parse(JSON.stringify(ext.manifest)) as Record<string, unknown>, i18nRes),
    getURL: (path: string): string => extensionUrl(ext.id, path),
    
    getPlatformInfo: (): Promise<{ os: string; arch: string }> =>
      Promise.resolve(hostPlatformInfo()),
    getBrowserInfo: (): Promise<{ name: string; version: string }> =>
      Promise.resolve(hostBrowserInfo()),
    
    getContexts: async (): Promise<Array<{ contextType: string }>> => [
      { contextType: "BACKGROUND" },
      ...pageClientsOf(ext.id).map(() => ({ contextType: "TAB" })),
    ],
    
    requestUpdateCheck: (): Promise<{ status: "no_update" }> => Promise.resolve({ status: "no_update" }),
    
    setUninstallURL: (url?: unknown) => {
      setUninstallUrlOf(ext.id, url);
      return Promise.resolve();
    },
    
    
    openOptionsPage: (): Promise<void> => {
      const url = extPageOpenUrl(ext, "options");
      if (!url) return Promise.reject(new Error("zeolite: no options page declared"));
      return TABS.create({ url, active: true }).then(() => undefined);
    },
    
    reload: (): void => {
      if (!mgr) throw new Error("zeolite: no manager attached to this engine");
      void (async () => {
        await mgr.reload(ext.id);
        deps.messenger.clear(ext.id);
        const live = mgr.get(ext.id);
        if (!live || !live.enabled || !live.background) return;
        if (backgroundIsServiceWorker(live)) {
          idleTerminate(ext.id); /* the next event wakes the fresh code */
          return;
        }
        await bootExtension(live);
      })().catch(() => {
        
      });
    },
    sendMessage: (...args: unknown[]): Promise<unknown> => {
      const [a, b] = args;
      if (typeof a === "string" && a.length > 0 && args.length > 1) {
        if (a === ext.id) return deps.messenger.sendMessage(ext.id, sender, b);
        return deps.messenger.sendMessageExternal(a, sender, b);
      }
      return deps.messenger.sendMessage(ext.id, sender, a);
    },
    onMessage: bridged<MessageListener>((l) => deps.messenger.onMessage(ext.id, l)),
    
    connect: (...args: unknown[]): ExtensionPort => {
      const [a, b] = args;
      const nameOf = (v: unknown): string =>
        v && typeof v === "object" && typeof (v as { name?: unknown }).name === "string"
          ? (v as { name: string }).name
          : "";
      
      if (typeof a === "string" && args.length > 1) {
        const name = nameOf(b);
        if (a === ext.id) return chromePortShape(deps.messenger.connect(ext.id, name, sender)) as unknown as ExtensionPort;
        return chromePortShape(deps.messenger.connectExternal(a, name, sender)) as unknown as ExtensionPort;
      }
      const name = typeof a === "string" ? a : nameOf(a);
      return chromePortShape(deps.messenger.connect(ext.id, name, sender)) as unknown as ExtensionPort;
    },
    onConnect: bridged<ConnectListener>((l) =>
      deps.messenger.onConnect(ext.id, (raw) => l(chromePortShape(raw) as unknown as ExtensionPort)),
    ),
    get lastError(): null {
      return null;
    },
    
    onInstalled: makeEvent<(details: unknown) => void>(),
    onStartup: makeEvent<() => void>(),
    
    onUpdateAvailable: makeEvent<(details: unknown) => void>(),
    onSuspend: onSuspendEvent,
    
    onMessageExternal: bridged<MessageListener>((l) => deps.messenger.onMessageExternal(ext.id, l)),
    onConnectExternal: bridged<ConnectListener>((l) =>
      deps.messenger.onConnectExternal(ext.id, (raw) => l(chromePortShape(raw) as unknown as ExtensionPort)),
    ),
  };
  
  const extensionNs =
    ext.manifestVersion === 2
      ? {
          inIncognitoContext: false,
          getURL: runtime.getURL,
          getBackgroundPage: (): null => null,
          getViews: (): unknown[] => [],
          
          isAllowedFileSchemeAccess: (): Promise<boolean> => Promise.resolve(false),
          isAllowedIncognitoAccess: (): Promise<boolean> => Promise.resolve(false),
          get lastError(): null {
            return null;
          },
        }
      : undefined;
  
  const i18nNs = makeI18nNs(i18nRes);
  
  const storageNs = ext.permissions.includes("storage")
    ? (() => {
        const areas = [deps.storage.local, deps.storage.sync, deps.storage.session];
        const onChanged = {
          addListener: (l: (changes: Record<string, unknown>, area: string) => void) => {
            if (offs.has(l)) return;
            const wrap = (changes: Record<string, unknown>, area: string) => {
              try {
                l(changes, area);
              } catch {
                /* a broken listener is the extension's own problem */
              }
            };
            for (const a of areas) a.addListener(wrap);
            offs.set(l, () => {
              for (const a of areas) a.removeListener(wrap);
            });
          },
          removeListener: (l: unknown) => {
            offs.get(l)?.();
            offs.delete(l);
          },
          hasListener: (l: unknown) => offs.has(l),
        };
        return {
          local: wrapArea(deps.storage.local),
          sync: {
            ...wrapArea(deps.storage.sync),
            QUOTA_BYTES: SYNC_QUOTA_BYTES,
            QUOTA_BYTES_PER_ITEM: SYNC_QUOTA_BYTES_PER_ITEM,
            MAX_ITEMS: SYNC_MAX_ITEMS,
            MAX_WRITE_OPERATIONS_PER_HOUR: SYNC_MAX_WRITE_OPERATIONS_PER_HOUR,
            MAX_WRITE_OPERATIONS_PER_MINUTE: SYNC_MAX_WRITE_OPERATIONS_PER_MINUTE,
          },
          session: {
            ...wrapArea(deps.storage.session),
            
            setAccessLevel: (arg: unknown) => setSessionAccessLevel(ext.id, arg),
          },
          
          managed: makeManagedArea(),
          onChanged,
        };
      })()
    : undefined;
  
  const tabsLegacyNs =
    ext.manifest.manifest_version === 2
      ? {
          executeScript: (a: unknown, b?: unknown): Promise<unknown[]> => {
            try {
              const call = legacyInjectCall("js", a, b);
              const tabId = call.tabId ?? TABS.activeTab()?.id;
              if (tabId === undefined) {
                return Promise.reject(new Error("zeolite: tabs.executeScript requires a tabId (no active tab)"));
              }
              
              return finishLegacyInject(
                SCRIPTING.legacyExecute(ext, tabId, call.details).then((results) => {
                  
                  const failed = results.find((r) => typeof r.error === "string");
                  if (failed) throw new Error(failed.error);
                  return results.map((r) => r.result);
                }),
                call.callback,
              );
            } catch (e) {
              
              return Promise.reject(e instanceof Error ? e : new Error(String(e)));
            }
          },
          insertCSS: (a: unknown, b?: unknown): Promise<void> => {
            try {
              const call = legacyInjectCall("css", a, b);
              const tabId = call.tabId ?? TABS.activeTab()?.id;
              if (tabId === undefined) {
                return Promise.reject(new Error("zeolite: tabs.insertCSS requires a tabId (no active tab)"));
              }
              return finishLegacyInject(SCRIPTING.legacyInsertCss(ext, tabId, call.details), call.callback);
            } catch (e) {
              return Promise.reject(e instanceof Error ? e : new Error(String(e)));
            }
          },
          removeCSS: (a: unknown, b?: unknown): Promise<void> => {
            try {
              const call = legacyInjectCall("rmcss", a, b);
              const tabId = call.tabId ?? TABS.activeTab()?.id;
              if (tabId === undefined) {
                return Promise.reject(new Error("zeolite: tabs.removeCSS requires a tabId (no active tab)"));
              }
              return finishLegacyInject(SCRIPTING.legacyRemoveCss(ext, tabId, call.details), call.callback);
            } catch (e) {
              return Promise.reject(e instanceof Error ? e : new Error(String(e)));
            }
          },
        }
      : undefined;

  
  const tabsNs = {
    get: (id: number) => {
      const t = TABS.get(id);
      return t ? Promise.resolve(tabView(ext, t)) : Promise.reject(new Error("Invalid tab ID: " + id));
    },
    getCurrent: () =>
      Promise.reject(new Error("zeolite: tabs.getCurrent may only be called from a tab context")),
    query: (q: Record<string, unknown> = {}) => {
      
      if (!ext.permissions.includes("tabs") && (q.url !== undefined || q.title !== undefined)) {
        return Promise.resolve(
          TABS.query(q)
            .filter((t) => hostPatternsMatch(ext.hostPermissions, t.url))
            .map((t) => tabView(ext, t)),
        );
      }
      return Promise.resolve(TABS.query(q).map((t) => tabView(ext, t)));
    },
    create: (props: Record<string, unknown> = {}) =>
      TABS.create(props as { url?: string; active?: boolean; index?: number }),
    update: (id: number | undefined, props: Record<string, unknown> = {}) =>
      TABS.update(id ?? null, props as { active?: boolean; url?: string }),
    remove: (ids: number | number[]) => TABS.remove(Array.isArray(ids) ? ids : [ids]),
    sendMessage: (tabId: number, msg: unknown, options?: { frameId?: number }) =>
      TABS.sendMessage(ext, tabId, msg, options),
    /* #519: Firefox's TAB_ID_NONE (-1) for no-browser-window states. */
    TAB_ID_NONE: -1,
    
    duplicate: (tabId: number, props?: { index?: number; active?: boolean }) => {
      const t = TABS.get(tabId);
      if (!t) return Promise.reject(new Error("Invalid tab ID: " + tabId));
      return TABS.create({
        url: t.url,
        ...(props?.active !== undefined ? { active: props.active } : {}),
        ...(props?.index !== undefined ? { index: props.index } : {}),
      });
    },
    
    highlight: async (info: { tabs?: unknown }) => {
      const ids = info && typeof info === "object" && Array.isArray(info.tabs) ? info.tabs : null;
      if (!ids || ids.length === 0) {
        throw new Error("zeolite: tabs.highlight requires a non-empty tabs array");
      }
      for (const id of ids) {
        if (typeof id !== "number" || !TABS.get(id)) {
          throw new Error("Invalid tab ID: " + String(id));
        }
      }
      await TABS.update(ids[ids.length - 1] as number, { active: true });
    },
    
    ...(tabsLegacyNs ?? {}),
    onCreated: makeTabsEvent(ext, "created"),
    onUpdated: makeTabsEvent(ext, "updated"),
    onActivated: makeTabsEvent(ext, "activated"),
    onRemoved: makeTabsEvent(ext, "removed"),
  };
  
  const win = (populate: boolean) => ({
    id: 1,
    focused: true,
    incognito: false,
    alwaysOnTop: false,
    state: "normal",
    ...(populate ? { tabs: TABS.list().map((t) => tabView(ext, t)) } : {}),
  });
  const windowsNs = {
    WINDOW_ID_CURRENT: -1,
    WINDOW_ID_NONE: -1,
    get: (id: number, opts?: { populate?: boolean }) =>
      id === 1 || id === -1
        ? Promise.resolve(win(!!opts?.populate))
        : Promise.reject(new Error("Invalid window ID: " + id)),
    getCurrent: (opts?: { populate?: boolean }) => Promise.resolve(win(!!opts?.populate)),
    getLastFocused: (opts?: { populate?: boolean }) => Promise.resolve(win(!!opts?.populate)),
    getAll: (opts?: { populate?: boolean }) => Promise.resolve([win(!!opts?.populate)]),
    onFocusChanged: makeEvent<(windowId: number) => void>(),
  };
  
  const scriptingNs = {
    executeScript: (inj: ScriptingInjection) => SCRIPTING.executeScript(ext, inj),
    insertCSS: (inj: ScriptingInjection) => SCRIPTING.insertCSS(ext, inj),
    removeCSS: (inj: ScriptingInjection) => SCRIPTING.removeCSS(ext, inj),
  };
  
  const webNavigationNs = {
    onBeforeNavigate: makeWebNavEvent(ext, "beforeNavigate"),
    onCommitted: makeWebNavEvent(ext, "committed"),
    onCompleted: makeWebNavEvent(ext, "completed"),
    onDOMContentLoaded: makeWebNavEvent(ext, "domcontentloaded"),
  };
  
  const contextMenusNs = {
    
    ACTION_MENU_TOP_LEVEL_LIMIT: 6,
    create: (props: Record<string, unknown> = {}) => MENUS.create(ext, props),
    update: async (id: string | number, props: Record<string, unknown> = {}) => {
      MENUS.update(ext.id, String(id), props);
    },
    remove: async (id: string | number) => {
      MENUS.remove(ext.id, String(id));
    },
    removeAll: () => MENUS.removeAll(ext.id),
    onClicked: makeMenusEvent(ext.id),
  };
  
  const downloadsNs = {
    download: (opts: Record<string, unknown>) =>
      DOWNLOADS.download(ext, opts as unknown as { url: string; filename?: string; saveAs?: boolean }),
    search: (query: Record<string, unknown> = {}) =>
      Promise.resolve(DOWNLOADS.search(ext, query as { id?: number })),
    
    erase: (query: Record<string, unknown> = {}) =>
      DOWNLOADS.erase(ext, query as { id?: number; limit?: number }),
    onChanged: makeDownloadsEvent(ext.id),
    onCreated: bridged<DownloadCreatedListener>((l) => DOWNLOADS.onCreated(ext.id, l)),
    onErased: bridged<DownloadErasedListener>((l) => DOWNLOADS.onErased(ext.id, l)),
  };
  
  const notificationsNs = ext.permissions.includes("notifications")
    ? (() => {
        return {
          create: (idOrOpts: unknown, maybeOpts?: unknown) =>
            maybeOpts === undefined
              ? NOTIFY.create(ext, null, idOrOpts as Record<string, unknown>)
              : NOTIFY.create(ext, idOrOpts as string, maybeOpts as Record<string, unknown>),
          update: (id: string, opts: Record<string, unknown>) => NOTIFY.update(ext, id, opts),
          clear: (id: string) => NOTIFY.clear(ext, id),
          getAll: () => NOTIFY.getAll(ext),
          getPermissionLevel: () => NOTIFY.getPermissionLevel(ext),
          onClicked: bridged<NotificationClickedListener>((l) => NOTIFY.onClicked(ext.id, l)),
          onClosed: bridged<NotificationClosedListener>((l) => NOTIFY.onClosed(ext.id, l)),
          onButtonClicked: bridged<ButtonClickedListener>((l) => NOTIFY.onButtonClicked(ext.id, l)),
        };
      })()
    : undefined;
  
  const actionNsFor = (kind: ActionKind) => {
    
    ACTION.touch(ext, kind);
    return {
    isEnabled: async (details?: { tabId?: number | null }) => ACTION.isEnabled(ext, kind, details),
    enable: async (tabId?: number | null) => {
      ACTION.enable(ext, kind, tabId);
    },
    disable: async (tabId?: number | null) => {
      ACTION.disable(ext, kind, tabId);
    },
    setTitle: async (details: Record<string, unknown> = {}) =>
      ACTION.setTitle(ext, kind, details as { title?: unknown; tabId?: number | null }),
    getTitle: async (details?: { tabId?: number | null }) => ACTION.getTitle(ext, kind, details),
    setBadgeText: async (details: Record<string, unknown> = {}) =>
      ACTION.setBadgeText(ext, kind, details as { text?: unknown; tabId?: number | null }),
    getBadgeText: async (details?: { tabId?: number | null }) => ACTION.getBadgeText(ext, kind, details),
    setBadgeBackgroundColor: async (details: Record<string, unknown> = {}) =>
      ACTION.setBadgeBackgroundColor(ext, kind, details as { color?: unknown; tabId?: number | null }),
    getBadgeBackgroundColor: async (details?: { tabId?: number | null }) =>
      ACTION.getBadgeBackgroundColor(ext, kind, details),
    setBadgeTextColor: async (details: Record<string, unknown> = {}) =>
      ACTION.setBadgeTextColor(ext, kind, details as { color?: unknown; tabId?: number | null }),
    getBadgeTextColor: async (details?: { tabId?: number | null }) =>
      ACTION.getBadgeTextColor(ext, kind, details),
    setPopup: async (details: Record<string, unknown> = {}) =>
      ACTION.setPopup(ext, kind, details as { popup?: unknown; tabId?: number | null }),
    getPopup: async (details?: { tabId?: number | null }) => ACTION.getPopup(ext, kind, details),
    setIcon: async (details: Record<string, unknown> = {}) =>
      ACTION.setIcon(ext, kind, details as { path?: unknown; tabId?: number | null }),
    onClicked: bridged<(tab: unknown, info?: unknown) => void>((l) =>
      ACTION.onClicked(ext.id, kind, (c) => {
        try {
          if (kind === "action") {
            
            const { tab, button, modifiers } = c;
            l(
              tab,
              {
                ...(button !== undefined ? { button } : {}),
                ...(modifiers ? { modifiers } : {}),
              },
            );
          } else {
            l(c.tab);
          }
        } catch {
          /* a broken listener is the extension's own problem */
        }
      }),
    ),
    };
  };
  const actionNs = ext.action?.kind === "action" ? actionNsFor("action") : undefined;
  const browserActionNs = ext.action?.kind === "browser_action" ? actionNsFor("browser_action") : undefined;
  
  const pageActionNs = ext.action?.kind === "page_action"
    ? (() => {
        ACTION.touch(ext, "page_action");
        return {
        isShown: async (details?: { tabId?: number | null }) => ACTION.isShown(ext, details),
        show: async (tabId: number) => {
          ACTION.show(ext, tabId);
        },
        hide: async (tabId: number) => {
          ACTION.hide(ext, tabId);
        },
        setTitle: async (details: Record<string, unknown> = {}) =>
          ACTION.setTitle(ext, "page_action", details as { title?: unknown; tabId?: number | null }),
        getTitle: async (details?: { tabId?: number | null }) =>
          ACTION.getTitle(ext, "page_action", details),
        setPopup: async (details: Record<string, unknown> = {}) =>
          ACTION.setPopup(ext, "page_action", details as { popup?: unknown; tabId?: number | null }),
        getPopup: async (details?: { tabId?: number | null }) =>
          ACTION.getPopup(ext, "page_action", details),
        setIcon: async (details: Record<string, unknown> = {}) =>
          ACTION.setIcon(ext, "page_action", details as { path?: unknown; tabId?: number | null }),
        onClicked: bridged<(info: unknown) => void>((l) =>
          ACTION.onClicked(ext.id, "page_action", (c) => {
            try {
              l(c.tab);
            } catch {
              /* a broken listener is the extension's own problem */
            }
          }),
        ),
        };
      })()
    : undefined;
  
  const cookiesNs = ext.permissions.includes("cookies")
    ? (() => {
        return {
          get: (d: Record<string, unknown> = {}) => cookiesGet(ext, d),
          getAll: (d?: Record<string, unknown>) => cookiesGetAll(ext, d),
          set: (d: Record<string, unknown> = {}) => cookiesSet(ext, d),
          remove: (d: Record<string, unknown> = {}) => cookiesRemove(ext, d),
          
          getAllCookieStores: () => cookiesGetAllCookieStores(),
          
          onChanged: bridged<CookieChangeListener>((l) => onCookieChanged(ext, l)),
        };
      })()
    : undefined;
  
  const permissionsNs = {
    contains: (perms: ApiPermissions = {}) => Promise.resolve(PERMS.contains(ext, perms)),
    getAll: () => Promise.resolve(PERMS.getAll(ext)),
    request: (perms: ApiPermissions = {}) => PERMS.request(ext, perms),
    remove: (perms: ApiPermissions = {}) => PERMS.remove(ext, perms),
    onAdded: bridged<PermListener>((l) => PERMS.subscribeAdded(l)),
    onRemoved: bridged<PermListener>((l) => PERMS.subscribeRemoved(l)),
  };
  
  const webRequestNs = ext.permissions.includes("webRequest")
    ? (() => {
        
        const SPEC_KEYS = new Set([
          "blocking",
          "requestHeaders",
          "responseHeaders",
          "requestBody",
          "asyncBlocking",
        ]);
        const reg = (kind: WrKind) => {
          const offs = new Map<unknown, () => void>();
          return {
            addListener: (l: unknown, filter?: { urls?: unknown }, extraInfoSpec?: unknown) => {
              let spec: string[] | undefined;
              if (extraInfoSpec !== undefined) {
                if (!Array.isArray(extraInfoSpec)) {
                  throw new Error("zeolite: extraInfoSpec must be an array of strings");
                }
                spec = extraInfoSpec.map(String);
                for (const s of spec) {
                  if (!SPEC_KEYS.has(s)) {
                    throw new Error("zeolite: unknown extraInfoSpec '" + s + "'");
                  }
                }
              }
              if (
                (kind === "beforeSendHeaders" || kind === "headersReceived") &&
                !ext.permissions.includes("webRequestBlocking")
              ) {
                
                const wantsBlocking = spec === undefined || spec.includes("blocking");
                if (wantsBlocking) {
                  throw new Error("zeolite: " + kind + " requires the 'webRequestBlocking' permission");
                }
              }
              if (offs.has(l)) return;
              offs.set(
                l,
                WEBREQ.register(ext.id, kind, l as never, {
                  
                  perm: () => ({
                    hostPatterns: [...ext.hostPermissions],
                    canBlock: ext.permissions.includes("webRequestBlocking"),
                  }),
                  urls: (Array.isArray(filter?.urls) ? filter!.urls : []).map(String),
                  spec,
                }),
              );
            },
            removeListener: (l: unknown) => {
              offs.get(l)?.();
              offs.delete(l);
            },
            hasListener: (l: unknown) => offs.has(l),
          };
        };
        
        const behaviorCalls: number[] = [];
        return {
          onBeforeRequest: reg("beforeRequest"),
          onBeforeSendHeaders: reg("beforeSendHeaders"),
          onSendHeaders: reg("sendHeaders"),
          onHeadersReceived: reg("headersReceived"),
          onBeforeRedirect: reg("beforeRedirect"),
          onResponseStarted: reg("responseStarted"),
          onCompleted: reg("completed"),
          onErrorOccurred: reg("errorOccurred"),
          MAX_HANDLER_BEHAVIOR_CHANGED_CALLS_PER_10_MINUTES: 20,
          handlerBehaviorChanged: (): Promise<void> => {
            const now = Date.now();
            while (behaviorCalls.length > 0 && now - behaviorCalls[0]! >= 600_000) {
              behaviorCalls.shift();
            }
            if (behaviorCalls.length >= 20) {
              return Promise.reject(
                new Error("zeolite: MAX_HANDLER_BEHAVIOR_CHANGED_CALLS_PER_10_MINUTES exceeded"),
              );
            }
            behaviorCalls.push(now);
            return Promise.resolve();
          },
        };
      })()
    : undefined;

  
  const dnrNs =
    ext.permissions.includes("declarativeNetRequest") ||
    ext.permissions.includes("declarativeNetRequestWithHostAccess")
      ? {
          MAX_NUMBER_OF_DYNAMIC_AND_SESSION_RULES: MAX_NUMBER_OF_DYNAMIC_AND_SESSION_RULES,
          GUARANTEED_MINIMUM_STATIC_RULES: GUARANTEED_MINIMUM_STATIC_RULES,
          MAX_NUMBER_OF_STATIC_RULESETS: MAX_NUMBER_OF_STATIC_RULESETS,
          MAX_NUMBER_OF_ENABLED_STATIC_RULESETS: MAX_NUMBER_OF_ENABLED_STATIC_RULESETS,
          updateDynamicRules: (u: unknown) => DNR.updateDynamicRules(ext.id, u),
          getDynamicRules: () => Promise.resolve(DNR.getDynamicRules(ext.id)),
          updateSessionRules: (u: unknown) => Promise.resolve(DNR.updateSessionRules(ext.id, u)),
          getSessionRules: () => Promise.resolve(DNR.getSessionRules(ext.id)),
          updateEnabledRulesets: (u: unknown) => DNR.updateEnabledRulesets(ext.id, u),
          getEnabledRulesets: () => Promise.resolve(DNR.getEnabledRulesets(ext.id)),
          getAvailableStaticRuleCount: () => DNR.getAvailableStaticRuleCount(ext.id),
          
          DYNAMIC_RULESET_ID,
          SESSION_RULESET_ID,
          MAX_NUMBER_OF_DYNAMIC_RULES,
          MAX_NUMBER_OF_SESSION_RULES,
          MAX_NUMBER_OF_REGEX_RULES,
          MAX_NUMBER_OF_DISABLED_STATIC_RULES,
          isRegexSupported: (re: unknown, caseSensitive?: unknown) => DNR.isRegexSupported(re, caseSensitive),
          updateStaticRules: (u: unknown) => DNR.updateStaticRules(ext.id, u),
          getDisabledRuleIds: (o: unknown) => DNR.getDisabledRuleIds(ext.id, o),
          testMatchOutcome: (req: unknown, opts?: unknown) => DNR.testMatchOutcome(ext.id, req, opts),
          
          ...(ext.permissions.includes("declarativeNetRequestFeedback")
            ? {
                getMatchedRules: () => DNR.getMatchedRules(),
                onRuleMatchedDebug: {
                  addListener: (l: (m: DnrMatchedRule) => void) => DNR.onRuleMatchedDebug.addListener(l),
                  removeListener: (l: (m: DnrMatchedRule) => void) => DNR.onRuleMatchedDebug.removeListener(l),
                  hasListener: (l: (m: DnrMatchedRule) => void) => DNR.onRuleMatchedDebug.hasListener(l),
                },
              }
            : {}),
        }
      : undefined;
  
  const alarmsNs = ext.permissions.includes("alarms")
    ? (() => {
        const offs = new Map<unknown, () => void>();
        const create = (name: string, info?: AlarmCreateInfo) => ALARMS.create(ext.id, name, info ?? {});
        return {
          create: (a: string | AlarmCreateInfo, b?: AlarmCreateInfo) => {
            if (typeof a === "string") create(a, b);
            else create("", a);
          },
          get: (name: string) => Promise.resolve(ALARMS.get(ext.id, name)),
          getAll: () => Promise.resolve(ALARMS.getAll(ext.id)),
          clear: (name?: string) => Promise.resolve(ALARMS.clear(ext.id, name)),
          clearAll: () => Promise.resolve(ALARMS.clearAll(ext.id)),
          onAlarm: {
            addListener: (l: (a: Alarm) => void) => {
              if (offs.has(l)) return;
              offs.set(l, ALARMS.onAlarm(ext.id, l));
            },
            removeListener: (l: (a: Alarm) => void) => {
              offs.get(l)?.();
              offs.delete(l);
            },
            hasListener: (l: (a: Alarm) => void) => offs.has(l),
          },
        };
      })()
    : undefined;
  
  const mgr = deps.manager ?? null;
  const mgmtPerm = () => {
    if (!ext.permissions.includes("management")) {
      throw new Error(
        "zeolite: management.get/getAll/setEnabled/uninstall require the 'management' permission",
      );
    }
  };
  const managementNs = {
    getSelf: async () => infoOf(mgr?.get(ext.id) ?? ext),
    get: async (id: string) => {
      mgmtPerm();
      const rec = mgr?.get(id);
      return rec ? infoOf(rec) : Promise.reject(new Error("no such extension: " + id));
    },
    getAll: async () => {
      mgmtPerm();
      return (mgr?.list() ?? []).map((r) => infoOf(r));
    },
    setEnabled: async (id: string, enabled: boolean) => {
      mgmtPerm();
      await (mgr?.setEnabled(id, enabled) ?? Promise.resolve());
      await bootEnabled();
    },
    uninstall: async (id: string) => {
      mgmtPerm();
      if (!mgr) throw new Error("zeolite: no manager attached to this engine");
      await mgr.uninstall(id);
    },
    uninstallSelf: async () => {
      if (!mgr) throw new Error("zeolite: no manager attached to this engine");
      await mgr.uninstall(ext.id);
    },
    onInstalled: bridged<MgmtListener>((l) => MGMT.on("installed", l)),
    onUninstalled: bridged<MgmtListener>((l) => MGMT.on("uninstalled", l)),
    onEnabled: bridged<MgmtListener>((l) => MGMT.on("enabled", l)),
    onDisabled: bridged<MgmtListener>((l) => MGMT.on("disabled", l)),
  };

  
  
  const browsingDataRemoveTypes: Record<string, (o: BrowsingDataOptions) => Promise<void>> = {
    appcache: () => browsingDataUnreachable("removeAppcache")(),
    cache: (o) => browsingDataRemoveCache(o),
    cookies: (o) => browsingDataRemoveCookies(o),
    downloads: (o) => browsingDataRemoveDownloads(o),
    formData: () => browsingDataUnreachable("removeFormData")(),
    fileSystems: () => browsingDataUnreachable("removeFileSystems")(),
    history: async (o: BrowsingDataOptions) => {
      const origins = keptOrigins(o);
      HISTORY.removeHistory({ since: o.since, origins: origins ?? undefined });
    },
    indexedDB: (o) => browsingDataRemoveIndexedDB(o),
    localStorage: () => browsingDataUnreachable("removeLocalStorage")(),
    passwords: () => browsingDataUnreachable("removePasswords")(),
    pluginData: () => browsingDataUnreachable("removePluginData")(),
    serviceWorkers: () => browsingDataRemoveServiceWorkers(),
    webSQL: () => browsingDataUnreachable("removeWebSQL")(),
  };
  const browsingDataNs = ext.permissions.includes("browsingData")
    ? {
        remove: async (options: BrowsingDataOptions = {}, dataToRemove: Record<string, unknown> = {}) => {
          for (const [kind, want] of Object.entries(dataToRemove)) {
            if (!want) continue;
            const fn = browsingDataRemoveTypes[kind];
            if (!fn) throw new Error("zeolite: unknown data type: " + kind);
            await fn(options);
          }
        },
        settings: browsingDataSettings,
        removeAppcache: browsingDataUnreachable("removeAppcache"),
        removeCache: (options: BrowsingDataOptions = {}) => browsingDataRemoveCache(options),
        removeCookies: (options: BrowsingDataOptions = {}) => browsingDataRemoveCookies(options),
        removeDownloads: (options: BrowsingDataOptions = {}) => browsingDataRemoveDownloads(options),
        removeFormData: browsingDataUnreachable("removeFormData"),
        removeFileSystems: browsingDataUnreachable("removeFileSystems"),
        removeHistory: async (options: BrowsingDataOptions = {}) => {
          const origins = keptOrigins(options);
          HISTORY.removeHistory({ since: options.since, origins: origins ?? undefined });
        },
        removeIndexedDB: (options: BrowsingDataOptions = {}) => browsingDataRemoveIndexedDB(options),
        removeLocalStorage: browsingDataUnreachable("removeLocalStorage"),
        removePasswords: browsingDataUnreachable("removePasswords"),
        removePluginData: browsingDataUnreachable("removePluginData"),
        removeServiceWorkers: () => browsingDataRemoveServiceWorkers(),
        removeWebSQL: browsingDataUnreachable("removeWebSQL"),
      }
    : undefined;

  
  const historyNs = ext.permissions.includes("history")
    ? (() => {
        return {
          search: (q: Record<string, unknown> = {}) => Promise.resolve(HISTORY.search(q as { text?: string; startTime?: number; endTime?: number; maxResults?: number })),
          getVisits: (d: Record<string, unknown> = {}) => {
            const url = typeof d.url === "string" ? d.url : null;
            if (url === null) return Promise.reject(new Error("zeolite: history.getVisits requires a url"));
            return Promise.resolve(HISTORY.getVisits(url));
          },
          addUrl: (d: Record<string, unknown> = {}) => {
            const url = typeof d.url === "string" && d.url.length > 0 ? d.url : null;
            if (url === null) return Promise.reject(new Error("zeolite: history.addUrl requires a url"));
            HISTORY.noteVisit(url);
            return Promise.resolve();
          },
          deleteUrl: (d: Record<string, unknown> = {}) => {
            const url = typeof d.url === "string" ? d.url : null;
            if (url === null) return Promise.reject(new Error("zeolite: history.deleteUrl requires a url"));
            HISTORY.deleteUrl(url);
            return Promise.resolve();
          },
          deleteRange: (d: Record<string, unknown> = {}) => {
            const startTime = typeof d.startTime === "number" ? d.startTime : NaN;
            const endTime = typeof d.endTime === "number" ? d.endTime : NaN;
            if (!Number.isFinite(startTime) || !Number.isFinite(endTime) || endTime < startTime) {
              return Promise.reject(new Error("zeolite: history.deleteRange requires startTime <= endTime"));
            }
            HISTORY.deleteRange(startTime, endTime);
            return Promise.resolve();
          },
          deleteAll: () => Promise.resolve(HISTORY.deleteAll()),
          
          onVisited: bridged((l: (item: HistoryItem) => void) =>
            HISTORY.onVisited((item) => {
              if (ext.permissions.includes("history")) l(item);
            })),
          onVisitRemoved: bridged((l: (change: HistoryChange) => void) =>
            HISTORY.onVisitRemoved((change) => {
              if (ext.permissions.includes("history")) l(change);
            })),
        };
      })()
    : undefined;

  
  const topSitesNs = ext.permissions.includes("topSites")
    ? {
        get: (details?: { limit?: unknown }) =>
          Promise.resolve(
            HISTORY.topSites(typeof details?.limit === "number" && details.limit > 0 ? details.limit : 12)
              .map((x) => ({ title: "", url: x.url })),
          ),
      }
    : undefined;

  
  const bookmarksNs = ext.permissions.includes("bookmarks")
    ? (() => {
        return {
          create: (details: BookmarkCreateDetails) => BOOKMARKS.create(ext.id, details),
          get: (idOrIdList: string | string[]) => BOOKMARKS.get(ext.id, idOrIdList),
          getChildren: (id: string) => BOOKMARKS.getChildren(ext.id, id),
          getRecent: (numberOfItems: number) => BOOKMARKS.getRecent(ext.id, numberOfItems),
          getTree: () => BOOKMARKS.getTree(ext.id),
          getSubTree: (id: string) => BOOKMARKS.getSubTree(ext.id, id),
          search: (query: BookmarkSearchQuery) => BOOKMARKS.search(ext.id, query),
          move: (id: string, destination: BookmarkMoveDestination) => BOOKMARKS.move(ext.id, id, destination),
          update: (id: string, changes: BookmarkUpdateChanges) => BOOKMARKS.update(ext.id, id, changes),
          remove: (id: string) => BOOKMARKS.remove(ext.id, id),
          removeTree: (id: string) => BOOKMARKS.removeTree(ext.id, id),
          onCreated: bridged<BookmarkCreatedListener>((l) => BOOKMARKS.onCreated(ext.id, l)),
          onRemoved: bridged<BookmarkRemovedListener>((l) => BOOKMARKS.onRemoved(ext.id, l)),
          onChanged: bridged<BookmarkChangedListener>((l) => BOOKMARKS.onChanged(ext.id, l)),
          onMoved: bridged<BookmarkMovedListener>((l) => BOOKMARKS.onMoved(ext.id, l)),
        };
      })()
    : undefined;

  
  const identityExtNs = ext.permissions.includes("identity") ? identityNs(ext) : undefined;
  const browser: Record<string, unknown> = {
    runtime,
    ...(extensionNs ? { extension: extensionNs } : {}),
    i18n: i18nNs,
    ...(storageNs && !isApiDetached("storage") ? { storage: storageNs } : {}),
    tabs: tabsNs,
    windows: windowsNs,
    scripting: scriptingNs,
    ...(isApiDetached("webNavigation") ? {} : { webNavigation: webNavigationNs }),
    ...(isApiDetached("menus") ? {} : { contextMenus: contextMenusNs, menus: contextMenusNs }),
    ...(isApiDetached("downloads") ? {} : { downloads: downloadsNs }),
    permissions: permissionsNs,
    ...(isApiDetached("management") ? {} : { management: managementNs }),
    ...(webRequestNs && !isApiDetached("webRequest") ? { webRequest: webRequestNs } : {}),
    ...(dnrNs && !isApiDetached("declarativeNetRequest") ? { declarativeNetRequest: dnrNs } : {}),
    ...(alarmsNs && !isApiDetached("alarms") ? { alarms: alarmsNs } : {}),
    ...(actionNs ? { action: actionNs } : {}),
    ...(browserActionNs ? { browserAction: browserActionNs } : {}),
    ...(pageActionNs ? { pageAction: pageActionNs } : {}),
    ...(notificationsNs && !isApiDetached("notifications") ? { notifications: notificationsNs } : {}),
    ...(cookiesNs && !isApiDetached("cookies") ? { cookies: cookiesNs } : {}),
    ...(browsingDataNs && !isApiDetached("browsingData") ? { browsingData: browsingDataNs } : {}),
    ...(historyNs && !isApiDetached("history") ? { history: historyNs } : {}),
    ...(topSitesNs && !isApiDetached("topSites") ? { topSites: topSitesNs } : {}),
    ...(bookmarksNs && !isApiDetached("bookmarks") ? { bookmarks: bookmarksNs } : {}),
    ...(identityExtNs && !isApiDetached("identity") ? { identity: identityExtNs } : {}),
  };
  
  installArgValidation(browser);
  /* Share implementations while honoring Chrome callbacks. */
  return { browser, chrome: chromeApi(browser) };
}


