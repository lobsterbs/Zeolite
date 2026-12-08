

import { redactSecrets } from "./diag";
import { senderIsProxiedPath } from "./cpgate";

declare const self: ServiceWorkerGlobalScope;

export interface DomInspectSession {
  clientId: string;
  /** Page generation pinned at authorize (bridge eval epoch). */
  gen: number;
  ts: number;
  /** Ship 2: the host page's explicit storage-view grant. */
  storage: boolean;
}

export type DomInspectOp = "snapshot" | "styles" | "console" | "highlight" | "storage";


const SESSION_CAP = 8;
const sessions = new Map<string, DomInspectSession>();


const CONSOLE_ENTRIES_CAP = 128;

const STORAGE_ENTRIES_CAP = 128;
/** Longest string forwarded per reply field. */
const FIELD_CAP = 2000;


let inspectorSource: Promise<string | null> | null = null;
function loadInspectorSource(): Promise<string | null> {
  inspectorSource ??= fetch(new URL("dominspect.js", self.location.href))
    .then((r) => (r.ok ? r.text() : null))
    .catch(() => null);
  return inspectorSource;
}

export function domInspectSession(clientId: string): DomInspectSession | null {
  return sessions.get(clientId) ?? null;
}


async function liveProxiedClient(clientId: string): Promise<Client | null> {
  if (typeof clientId !== "string" || clientId.length < 1 || clientId.length > 256) return null;
  let client: Client | undefined;
  try {
    client = await self.clients.get(clientId);
  } catch {
    return null;
  }
  if (!client || !client.url) return null;
  try {
    const u = new URL(client.url);
    if (u.origin !== self.location.origin || !senderIsProxiedPath(u.pathname, u.search)) return null;
  } catch {
    return null;
  }
  return client;
}

function relayOnce(
  client: Client,
  payload: Record<string, unknown>,
  timeoutMs: number,
  transfer: Transferable[] = [],
): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const mc = new MessageChannel();
    let done = false;
    const finish = (v: Record<string, unknown> | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      mc.port1.onmessage = null;
      resolve(v);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    mc.port1.onmessage = (ev: MessageEvent) => {
      const d = ev.data as Record<string, unknown> | null | undefined;
      finish(d && typeof d === "object" ? d : null);
    };
    try {
      client.postMessage({ type: payload.ctl ? "zl:domInspectCtl" : "zl:domInspectReq", ...payload }, [
        mc.port2,
        ...transfer,
      ]);
    } catch {
      finish(null);
    }
  });
}


export async function domInspectAuthorize(
  clientId: string,
  timeoutMs = 3000,
  opts?: { storage?: boolean },
): Promise<{
  ok: boolean;
  error?: string;
  gen?: number;
}> {
  const client = await liveProxiedClient(clientId);
  if (!client) return { ok: false, error: "no live proxied client for clientId" };
  const code = await loadInspectorSource();
  if (code === null) return { ok: false, error: "inspector bundle unavailable" };
  const handshake = await relayOnce(
    client,
    { on: true, ctl: true, code, storage: opts?.storage === true },
    timeoutMs,
  );
  if (!handshake || handshake.ok !== true || typeof handshake.gen !== "number") {
    
    return { ok: false, error: "bridge did not answer the authorize handshake" };
  }
  sessions.delete(clientId); /* re-authorize refreshes in place */
  sessions.set(clientId, {
    clientId,
    gen: handshake.gen as number,
    ts: Date.now(),
    storage: opts?.storage === true,
  });
  if (sessions.size > SESSION_CAP) {
    const oldest = sessions.keys().next();
    if (!oldest.done) sessions.delete(oldest.value);
  }
  return { ok: true, gen: handshake.gen as number };
}


export function domInspectRevoke(clientId: string): boolean {
  const had = sessions.delete(clientId);
  if (had) {
    void liveProxiedClient(clientId).then((c) => {
      c?.postMessage({ type: "zl:domInspectCtl", on: false });
    });
  }
  return had;
}


function gate(s: string): string {
  return redactSecrets(s).slice(0, FIELD_CAP);
}

function gateDeep(v: unknown, depth: number): unknown {
  if (typeof v === "string") return gate(v);
  if (Array.isArray(v)) {
    if (depth > 6) return null;
    return v.slice(0, 512).map((x) => gateDeep(x, depth + 1));
  }
  if (v && typeof v === "object") {
    if (depth > 6) return null;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>).slice(0, 64)) {
      out[k] = gateDeep(x, depth + 1);
    }
    return out;
  }
  return v;
}

function gateReply(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw).slice(0, 32)) {
    out[k] = gateDeep(v, 0);
  }
  return out;
}

function storageViewOk(v: unknown): boolean {
  if (!v || typeof v !== "object") return false;
  const view = v as { entries?: unknown; unavailable?: unknown };
  if (Array.isArray(view.entries) && view.entries.length > STORAGE_ENTRIES_CAP) return false;
  return true;
}


export async function domInspectRequest(
  clientId: string,
  op: DomInspectOp,
  nodeId?: number,
  timeoutMs = 5000,
): Promise<Record<string, unknown>> {
  const session = sessions.get(clientId);
  if (!session) return { ok: false, error: "no inspection session for clientId" };
  if (op === "storage" && session.storage !== true) {
    return { ok: false, error: "storage view not granted for this session" };
  }
  const client = await liveProxiedClient(clientId);
  if (!client) {
    sessions.delete(clientId);
    return { ok: false, error: "client is gone (navigation closed it)" };
  }
  const raw = await relayOnce(client, { op, nodeId }, timeoutMs);
  if (!raw || raw.ok !== true) {
    return { ok: false, error: raw && typeof raw.error === "string" ? raw.error : "bridge did not answer" };
  }
  if (raw.gen !== session.gen) {
    
    sessions.delete(clientId);
    return { ok: false, stale: true, error: "stale document generation; authorize again" };
  }
  if (op === "console" && Array.isArray(raw.entries) && raw.entries.length > CONSOLE_ENTRIES_CAP) {
    return { ok: false, error: "bridge console reply over cap" };
  }
  if (op === "storage" && (!storageViewOk(raw.local) || !storageViewOk(raw.session))) {
    return { ok: false, error: "bridge storage reply over cap" };
  }
  return gateReply(raw);
}


export function domInspectResetForTests(): void {
  sessions.clear();
  inspectorSource = null;
}
