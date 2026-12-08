

import type { ExtensionId } from "./types";

const urls = new Map<ExtensionId, string>();

export function setUninstallUrlOf(id: ExtensionId, url: unknown): void {
  if (url === undefined || url === null || url === "") {
    urls.delete(id);
    return;
  }
  if (typeof url !== "string") {
    throw new Error("zeolite: runtime.setUninstallURL: url must be a string");
  }
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error("zeolite: runtime.setUninstallURL: url must be an absolute URL");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    throw new Error("zeolite: runtime.setUninstallURL: only http(s) URLs are supported");
  }
  urls.set(id, url);
}

export function uninstallUrlOf(id: ExtensionId): string | null {
  return urls.get(id) ?? null;
}

export function dropUninstallUrl(id: ExtensionId): void {
  urls.delete(id);
}
