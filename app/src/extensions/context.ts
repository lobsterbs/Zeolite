

import { buildApi } from "./runtime";
import { resolvePackageI18n } from "./i18n";
import { ExtensionStorageArea } from "./storage";
import { openDb } from "./idb";
import { ExtensionMessenger } from "./messaging";
import { extensions } from "./manager";
import type { ExtensionId, ExtensionRecord } from "./types";

export const MESSENGER = new ExtensionMessenger();


MESSENGER.setExternallyConnectableProvider((id) => extensions.get(id) ?? null);

export interface ExtensionContext {
  storage: {
    local: ExtensionStorageArea;
    sync: ExtensionStorageArea;
    session: ExtensionStorageArea;
  };
  api: { browser: Record<string, unknown>; chrome: Record<string, unknown> };
}

const contexts = new Map<ExtensionId, ExtensionContext>();

export async function getExtensionContext(ext: ExtensionRecord): Promise<ExtensionContext> {
  let ctx = contexts.get(ext.id);
  if (ctx) return ctx;
  const db = await openDb();
  
  const local = new ExtensionStorageArea(
    ext.id,
    "local",
    "local",
    ext.permissions.includes("unlimitedStorage") ? Number.POSITIVE_INFINITY : undefined,
  );
  const sync = new ExtensionStorageArea(ext.id, "sync", "sync");
  const session = new ExtensionStorageArea(ext.id, "session", "session");
  await local.load(db);
  await sync.load(db);
  const sender = { extensionId: ext.id, id: ext.id, context: "background" as const, url: null };
  const i18n = await resolvePackageI18n(
    typeof ext.manifest.default_locale === "string" ? ext.manifest.default_locale : "",
    (p) => extensions.getResource(ext.id, p, { fromWeb: false }),
  );
  const api = buildApi(ext, sender, {
    messenger: MESSENGER,
    storage: { local, sync, session },
    manager: extensions,
    i18n,
  });
  ctx = { storage: { local, sync, session }, api };
  contexts.set(ext.id, ctx);
  return ctx;
}
