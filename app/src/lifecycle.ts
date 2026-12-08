

/// <reference lib="webworker" />
declare const self: ServiceWorkerGlobalScope;

import { DIAG } from "./diag";
import { decodeClientUrl } from "./codec";
import { isProxiedClientId, senderIsHostPage } from "./cpgate";
import type { ActionOp } from "./extensions/action";
import type { DownloadOp } from "./extensions/downloads";
import type { NotifyOp } from "./extensions/notifications";
import type { DevtoolsOp } from "./extensions/devtools";
import type { ScriptingMessage } from "./extensions/scripting";
import type { TabMessage, TabsOp } from "./extensions/tabs";


export interface WinClient {
  url: string;
  postMessage(msg: unknown, transfer?: Transferable[]): void;
}

/** Every window client of this worker. */
export async function windowClients(): Promise<WinClient[]> {
  return (await self.clients.matchAll({ type: "window" })) as unknown as WinClient[];
}


export function isHostClient(c: WinClient): boolean {
  
  if (isProxiedClientId((c as { id?: string }).id)) return false;
  return senderIsHostPage(c.url, self.location.origin);
}


export function clientDest(c: WinClient): string | null {
  try {
    return decodeClientUrl(new URL(c.url, self.location.origin));
  } catch {
    return null;
  }
}


export function raceBoot<T>(p: Promise<T>, label: string, ms = 10000): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>((res) => {
    timer = setTimeout(() => {
      DIAG.emit({
        category: "SERVICE_WORKER",
        severity: "error",
        message: "boot step wedged; continuing degraded: " + label,
      });
      res(undefined);
    }, ms);
  });
  return Promise.race([p, deadline]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/** The boot deadline every gate shares (#249). */
export const BOOT_DEADLINE_MS = 10000;


export function installLifecycle(
  e: ExtendableEvent,
  prewarm: () => Promise<void>,
  ms = BOOT_DEADLINE_MS,
): void {
  void self.skipWaiting();
  
  const start = (): Promise<void> => {
    try {
      return prewarm();
    } catch {
      
      return Promise.resolve();
    }
  };
  e.waitUntil(
    raceBoot(
      start().then(() => undefined, () => undefined),
      "rewriter prewarm",
      ms,
    ),
  );
}

/** The four independent extension boot phases (#245). */
export interface BootPhases {
  startup(): Promise<void> | void;
  boot(): Promise<void> | void;
  wireAlarm(): void;
  wireMgmt(): void;
}


export async function bootExtensionSubsystem(p: BootPhases, ms = BOOT_DEADLINE_MS): Promise<void> {
  
  const phase = (fail: string, run: () => Promise<void> | void): Promise<void> =>
    raceBoot(Promise.resolve().then(run), fail, ms)
      .catch((err: unknown) => {
        DIAG.emit({
          category: "EXTENSION",
          severity: "error",
          message: fail + " (" + String(err) + ")",
        });
      });
  await phase("extension registry restore failed; subsystem degraded", p.startup);
  await phase("enabled-extension boot failed", p.boot);
  await phase("alarm wake wiring failed", p.wireAlarm);
  await phase("management wiring failed", p.wireMgmt);
}

/** The registries whose dispatch seams get wired (#243). */
export interface DispatchHosts {
  tabs: {
    setDispatch(fn: ((op: TabsOp) => void) | null): void;
    setMessageDispatch(
      fn: ((tabId: number, tabUrl: string, extId: string, payload: TabMessage) => void) | null,
    ): void;
  };
  scripting: { setDispatch(fn: ((msg: ScriptingMessage, reply: MessagePort | null) => void) | null): void };
  downloads: { setDispatch(fn: ((op: DownloadOp) => void) | null): void };
  notify: { setDispatch(fn: ((op: NotifyOp) => void) | null): void };
  action: { setDispatch(fn: ((op: ActionOp) => void) | null): void };
  devtools: { setDispatch(fn: ((op: DevtoolsOp) => void) | null): void };
}


export function wireDispatchers(
  hosts: DispatchHosts,
  getClients: () => Promise<WinClient[]> = windowClients,
): void {
  const each = (deliver: (c: WinClient) => void): void => {
    void getClients().then((cs) => {
      for (const c of cs) deliver(c);
    });
  };
  hosts.tabs.setDispatch((op) =>
    each((c) => {
      if (isHostClient(c)) c.postMessage({ type: "zl:tabsOp", op });
    }),
  );
  hosts.tabs.setMessageDispatch((_tabId, tabUrl, extId, payload) =>
    each((c) => {
      if (clientDest(c) === tabUrl) {
        c.postMessage({ type: "zl:tabMessage", extId, dest: tabUrl, payload });
      }
    }),
  );
  
  hosts.scripting.setDispatch((msg, reply) => {
    if (reply) {
      void getClients().then((cs) => {
        for (const c of cs) {
          if (clientDest(c) === msg.dest) {
            c.postMessage(msg, [reply]);
            return;
          }
        }
        try {
          reply.close();
        } catch {
          /* already closed */
        }
      });
      return;
    }
    each((c) => {
      if (clientDest(c) === msg.dest) c.postMessage(msg);
    });
  });
  hosts.downloads.setDispatch((op) =>
    each((c) => {
      if (isHostClient(c)) c.postMessage({ type: "zl:downloadOp", op });
    }),
  );
  hosts.notify.setDispatch((op) =>
    each((c) => {
      if (isHostClient(c)) c.postMessage({ type: "zl:notifyOp", op });
    }),
  );
  hosts.action.setDispatch((op) =>
    each((c) => {
      if (isHostClient(c)) c.postMessage({ type: "zl:actionOp", op });
    }),
  );
  hosts.devtools.setDispatch((op) =>
    each((c) => {
      if (isHostClient(c)) c.postMessage({ type: "zl:devtoolsOp", op });
    }),
  );
}
