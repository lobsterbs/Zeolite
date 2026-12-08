

import { getDomain } from "tldts";
import { DIAG } from "./diag";
import { decodeClientUrl } from "./codec";
import { allowlistedHostFor, isRulesEnabled, loadRules, siteOverrideFor } from "./rules";
import { ghosteryEngine, wasmAdblockEngine } from "./ghostery";
import { COSMETIC_STYLE_CAP, type CosmeticEngineLike } from "./cosmetics";


const QUERY_CAP = 24;
const CLIENT_CAP = 512;
const CLASSES_CAP = 512;
const IDS_CAP = 128;
const TOKEN_LEN = 128;

interface ClientState {
  queries: number;
  applied: number;
  reported: boolean;
}


const clients = new Map<string, ClientState>();

function stateFor(id: string): ClientState {
  let s = clients.get(id);
  if (!s) {
    if (clients.size >= CLIENT_CAP) {
      const oldest = clients.keys().next();
      if (!oldest.done) clients.delete(oldest.value);
    }
    s = { queries: 0, applied: 0, reported: false };
    clients.set(id, s);
  }
  return s;
}

function reply(port: { postMessage(d: unknown): void; close(): void }, obj: Record<string, unknown>): void {
  try {
    port.postMessage(obj);
  } catch {
    /* client went away */
  } finally {
    try {
      port.close();
    } catch {
      /* already closed */
    }
  }
}

/* One bounded DIAG row per client, counts only. */
function diagOnce(state: ClientState, message: string, url: string): void {
  if (state.reported) return;
  state.reported = true;
  DIAG.emit({
    category: "REWRITE",
    cause: "rewrite",
    severity: "info",
    stage: "REWRITE_STARTED",
    message,
    url,
  });
}


function boundedTokens(v: unknown, cap: number): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (let i = 0; i < v.length && out.length < cap; i++) {
    const t = v[i];
    if (typeof t === "string" && t.length > 0 && t.length <= TOKEN_LEN) out.push(t);
  }
  return out;
}

export async function handleCosmeticTokens(e: ExtendableMessageEvent): Promise<void> {
  const port = e.ports?.[0];
  const client = e.source as { id?: unknown; url?: unknown } | null;
  if (!port || !client || typeof client.id !== "string" || typeof client.url !== "string") return;
  const msg = e.data as { classes?: unknown; ids?: unknown; done?: unknown } | null;

  let docUrl: string | null = null;
  try {
    docUrl = decodeClientUrl(new URL(client.url));
  } catch {
    docUrl = null;
  }
  
  if (!docUrl) {
    reply(port, { ok: true, off: true });
    return;
  }
  const state = stateFor(client.id);

  
  if (msg?.done === true) {
    diagOnce(
      state,
      "adblock cosmetic dyn arm: " + state.queries + " queries, " + state.applied + " selectors applied, done",
      docUrl,
    );
    clients.delete(client.id);
    reply(port, { ok: true, done: true });
    return;
  }

  
  const engineRules = await loadRules();
  if (
    !isRulesEnabled() ||
    allowlistedHostFor(engineRules, docUrl, "document") !== null ||
    siteOverrideFor(docUrl)?.adblock === false
  ) {
    diagOnce(state, "adblock cosmetic dyn arm refused: toggle, allowlist or per-site override", docUrl);
    reply(port, { ok: true, off: true });
    return;
  }

  if (state.queries >= QUERY_CAP) {
    diagOnce(
      state,
      "adblock cosmetic dyn arm: query budget exhausted (" + QUERY_CAP + "), refusing further queries",
      docUrl,
    );
    reply(port, { ok: true, off: true });
    return;
  }
  state.queries += 1;

  const classes = boundedTokens(msg?.classes, CLASSES_CAP);
  const ids = boundedTokens(msg?.ids, IDS_CAP);
  let hostname = "";
  try {
    hostname = new URL(docUrl).hostname.toLowerCase();
  } catch {
    hostname = "";
  }

  const wasm = wasmAdblockEngine();
  let styles = "";
  if (wasm) {
    try {
      styles = wasm.hidden_css(docUrl, JSON.stringify(classes), JSON.stringify(ids));
    } catch {
      styles = "";
    }
    if (typeof styles !== "string") styles = "";
  } else {
    const eng = ghosteryEngine() as unknown as CosmeticEngineLike | null;
    if (!eng) {
      /* Lists still loading: the page runtime retries once. */
      reply(port, { ok: true, pending: true });
      return;
    }
    try {
      const out = eng.getCosmeticsFilters({
        url: docUrl,
        hostname,
        domain: getDomain(hostname) ?? "",
        classes,
        ids,
        
        getBaseRules: false,
        getRulesFromDOM: true,
        getRulesFromHostname: false,
        getInjectionRules: false,
        getExtendedRules: false,
        callerContext: "zl-cosmetic-dyn",
      });
      styles = typeof out.styles === "string" ? out.styles : "";
    } catch {
      styles = "";
    }
  }
  if (styles.length > COSMETIC_STYLE_CAP) styles = styles.slice(0, COSMETIC_STYLE_CAP);
  state.applied += Math.min(styles ? styles.split("{").length - 1 : 0, 4096);
  reply(port, { ok: true, styles });
}
