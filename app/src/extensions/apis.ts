export const OPTIONAL_API_MODULES = [
  "alarms",
  "bookmarks",
  "browsingData",
  "cookies",
  "declarativeNetRequest",
  "downloads",
  "history",
  "identity",
  "management",
  "menus",
  "notifications",
  "storage",
  "topSites",
  "webNavigation",
  "webRequest",
] as const;

export type OptionalApiModule = (typeof OPTIONAL_API_MODULES)[number];

const detached = new Set<OptionalApiModule>();

export function detachApiModule(name: OptionalApiModule): void {
  detached.add(name);
}

export function reattachApiModule(name: OptionalApiModule): void {
  detached.delete(name);
}

export function isApiDetached(name: OptionalApiModule): boolean {
  return detached.has(name);
}

export function resetApiModules(): void {
  detached.clear();
}
