

import { SCRIPTING } from "./scripting";
import { TABS } from "./tabs";
import type { ExtensionRecord } from "./types";

export interface DevtoolsBinding {
  extId: string;
  tabId: number;
}


const devtoolsClients = new Map<string, DevtoolsBinding>();

export function registerDevtoolsClient(clientId: string | undefined, extId: string, tabId: number): void {
  if (clientId && Number.isInteger(tabId)) devtoolsClients.set(clientId, { extId, tabId });
}

export function devtoolsBindingOf(clientId: string | undefined): DevtoolsBinding | null {
  return clientId ? (devtoolsClients.get(clientId) ?? null) : null;
}

export function devtoolsTabOf(clientId: string | undefined): number | null {
  const b = devtoolsBindingOf(clientId);
  return b ? b.tabId : null;
}


export interface DevtoolsPanel {
  id: string;
  extId: string;
  clientId: string;
  tabId: number;
  title: string;
  iconPath: string | null;
  pagePath: string;
}

const panels = new Map<string, DevtoolsPanel>();
const PANEL_CAP = 256;

export type DevtoolsOp =
  | {
      type: "createPanel";
      extId: string;
      tabId: number;
      panelId: string;
      title: string;
      iconPath: string | null;
      pagePath: string;
    };

class DevtoolsHost {
  private dispatch: ((op: DevtoolsOp) => void) | null = null;

  setDispatch(fn: ((op: DevtoolsOp) => void) | null): void {
    this.dispatch = fn;
  }

  private binding(rec: ExtensionRecord, clientId: string | undefined): DevtoolsBinding {
    const b = devtoolsBindingOf(clientId);
    if (!b || b.extId !== rec.id) {
      throw new Error("zeolite: devtools APIs are only available to a devtools page of this extension");
    }
    return b;
  }

  async handleDevtoolsCall(
    rec: ExtensionRecord,
    clientId: string | undefined,
    path: string[],
    args: unknown[],
  ): Promise<{ ok: boolean; response?: unknown; error?: string }> {
    try {
      const ns = path[1] ?? "";
      const op = path[2] ?? "";
      if (ns === "inspectedWindow" && op === "eval") {
        const b = this.binding(rec, clientId);
        const opts = args[1];
        const evalInFunction =
          typeof opts === "object" && opts !== null && (opts as Record<string, unknown>).evalInFunction === true;
        try {
          const result = await SCRIPTING.evalExpression(rec, b.tabId, String(args[0]), evalInFunction);
          return { ok: true, response: result };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }
      if (ns === "inspectedWindow" && op === "reload") {
        const b = this.binding(rec, clientId);
        const tab = TABS.get(b.tabId);
        if (!tab) return { ok: false, error: "Invalid tab ID: " + b.tabId };
        
        await TABS.update(b.tabId, { url: tab.url });
        return { ok: true };
      }
      if (ns === "panels" && op === "create") {
        const b = this.binding(rec, clientId);
        const title = args[0];
        const pagePath = args[2];
        if (typeof title !== "string" || title === "") {
          return { ok: false, error: "zeolite: panels.create requires a title" };
        }
        if (typeof pagePath !== "string" || pagePath === "") {
          return { ok: false, error: "zeolite: panels.create requires a page path" };
        }
        const iconPath = typeof args[1] === "string" && args[1] !== "" ? (args[1] as string) : null;
        if (panels.size >= PANEL_CAP) {
          const oldest = panels.keys().next().value;
          if (oldest !== undefined) panels.delete(oldest);
        }
        const id = crypto.randomUUID();
        panels.set(id, { id, extId: rec.id, clientId: clientId ?? "", tabId: b.tabId, title, iconPath, pagePath });
        this.dispatch?.({ type: "createPanel", extId: rec.id, tabId: b.tabId, panelId: id, title, iconPath, pagePath });
        
        return { ok: true, response: { id, title } };
      }
      return { ok: false, error: "no such api: devtools." + ns + (op ? "." + op : "") };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}

export const DEVTOOLS = new DevtoolsHost();
