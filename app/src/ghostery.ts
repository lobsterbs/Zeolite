



import {
  FiltersEngine,
  Request as GhosteryRequest,
  type RequestType,
} from "@ghostery/adblocker";
import type { ResourceType } from "./rules";
import { initAdblockWasm, type AdblockWasmGlue, type WasmAdblockLike } from "./adblockwasm";
import { DIAG } from "./diag";
import { loadInflight } from "./loadstate";
import { activeStreams, firstStreamSettled } from "./streams-alive";

const REFRESH_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

const MIN_NETWORK_FILTERS = 1000;
const RETRY_AFTER_MS = 60 * 1000;

const RETRY_CAP_MS = 15 * 60 * 1000;
let retryDelay = RETRY_AFTER_MS;

declare const __ZL_LISTS_ORIGIN__: string;
const LISTS_ORIGIN = __ZL_LISTS_ORIGIN__;
const LISTS_PATH = "/ghostery/adblocker/master/packages/adblocker/assets/";


export const WASM_LIST_URLS: readonly string[] = [
  LISTS_ORIGIN + LISTS_PATH + "easylist/easylist.txt",
  LISTS_ORIGIN + LISTS_PATH + "ublock-origin/badware.txt",
  LISTS_ORIGIN + LISTS_PATH + "ublock-origin/filters-2020.txt",
  LISTS_ORIGIN + LISTS_PATH + "ublock-origin/filters-2021.txt",
  LISTS_ORIGIN + LISTS_PATH + "ublock-origin/filters-2022.txt",
  LISTS_ORIGIN + LISTS_PATH + "ublock-origin/filters-2023.txt",
  LISTS_ORIGIN + LISTS_PATH + "ublock-origin/filters-2024.txt",
  LISTS_ORIGIN + LISTS_PATH + "ublock-origin/filters.txt",
  LISTS_ORIGIN + LISTS_PATH + "ublock-origin/quick-fixes.txt",
  LISTS_ORIGIN + LISTS_PATH + "ublock-origin/resource-abuse.txt",
  LISTS_ORIGIN + LISTS_PATH + "ublock-origin/unbreak.txt",
  LISTS_ORIGIN + LISTS_PATH + "easylist/easyprivacy.txt",
  LISTS_ORIGIN + LISTS_PATH + "ublock-origin/privacy.txt",
];

let fetchLists: typeof fetch | null = null;
let engine: FiltersEngine | null = null;

let wasmEngine: WasmAdblockLike | null = null;
let wasmDead = false;
let loading: Promise<void> | null = null;
let retryAt = 0;
let refreshAt = 0

let notLoadedReported = false;

export interface GhosteryRedirect {
  body: string;
  contentType: string;
}

export interface GhosteryDecision {
  host: string;
  redirect?: GhosteryRedirect;
}


export function requestType(type: ResourceType, destination?: string): RequestType {
  if (destination === "iframe" || destination === "frame") return "sub_frame";
  if (destination === "document") return "document";
  if (destination === "object") return "object";
  if (destination === "audio" || destination === "video") return "media";
  switch (type) {
    case "document":
      return "document";
    case "script":
    case "worker":
    case "wasm":
      return "script";
    case "style":
      return "stylesheet";
    case "image":
      return "image";
    case "font":
      return "font";
    case "media":
      return "media";
    case "websocket":
      return "websocket";
    case "fetch":
      return "xmlhttprequest";
    case "eventsource":
      return "eventsource";
    case "manifest":
      return "manifest";
    default:
      return "other";
  }
}

async function fetchListsText(url: string): Promise<string> {
  const response = await fetchLists!(url);
  return response.text();
}

async function loadEngine(force = false): Promise<void> {
  if (loading || !fetchLists || ((engine || wasmEngine) && !force) || Date.now() < retryAt) {
    return loading ?? Promise.resolve();
  }
  loading = (async () => {
    try {
      let installed = false;
      
      if (!wasmDead) {
        let glue: AdblockWasmGlue | undefined;
        try {
          glue = await initAdblockWasm();
        } catch (err) {
          wasmDead = true;
          DIAG.emit({
            requestId: DIAG.trace(),
            category: "TRANSPORT",
            cause: "proxy",
            severity: "info",
            stage: "UPSTREAM_RESPONSE",
            message:
              "adblock wasm arm unavailable (" +
              (err instanceof Error ? err.message : String(err)) +
              "); the TS matcher stays authoritative",
          });
        }
        if (glue) {
          try {
            const lists = await Promise.all(WASM_LIST_URLS.map(fetchListsText));
            const fresh = new glue.WasmAdblock(JSON.stringify(lists));
            const rules = fresh.input_rules();
            
            if (rules < MIN_NETWORK_FILTERS || !fresh.canary_blocks()) {
              DIAG.emit({
                requestId: DIAG.trace(),
                category: "TRANSPORT",
                cause: "proxy",
                severity: "warning",
                stage: "UPSTREAM_RESPONSE",
                message:
                  "adblock wasm engine parsed " + rules + " input rules from the filter lists (canary " +
                  (fresh.canary_blocks() ? "blocked" : "not blocked") +
                  "); empty or partial matcher, falling back to the TS matcher",
              });
            } else {
              wasmEngine = fresh;
              installed = true;
            }
          } catch (err) {
            DIAG.emit({
              requestId: DIAG.trace(),
              category: "TRANSPORT",
              cause: "proxy",
              severity: "warning",
              stage: "UPSTREAM_RESPONSE",
              message:
                "adblock wasm arm failed to build (" +
                (err instanceof Error ? err.message : String(err)) +
                "); falling back to the TS matcher",
            });
          }
        }
      }
      if (!installed) {
        
        const bodies = await Promise.all(WASM_LIST_URLS.map(fetchListsText));
        const fresh = await FiltersEngine.parse(bodies.join("\n"), {
          enableCompression: false,
        });
        
        const network = fresh.getFilters().networkFilters.length;
        if (network < MIN_NETWORK_FILTERS) {
          retryAt = Date.now() + retryDelay;
          refreshAt = retryAt;
          retryDelay = Math.min(retryDelay * 4, RETRY_CAP_MS);
          DIAG.emit({
            requestId: DIAG.trace(),
            category: "TRANSPORT",
            cause: "proxy",
            severity: "warning",
            stage: "UPSTREAM_RESPONSE",
            message:
              "ghostery filter lists parsed " + network + " network filters (empty or partial matcher); " +
              (engine ? "keeping the previously loaded rules" : "local rules stay active") +
              "; retrying after cooldown",
          });
          return;
        }
        engine = fresh;
      }
      retryAt = 0;
      retryDelay = RETRY_AFTER_MS;
      refreshAt = Date.now() + REFRESH_AFTER_MS;
    } catch (err) {
      
      retryAt = Date.now() + retryDelay;
      refreshAt = retryAt;
      retryDelay = Math.min(retryDelay * 4, RETRY_CAP_MS);
      DIAG.emit({
        requestId: DIAG.trace(),
        category: "TRANSPORT",
        cause: "proxy",
        severity: "warning",
        stage: "UPSTREAM_REQUEST",
        message:
          "ghostery filter-list load failed: " +
          (err instanceof Error ? err.message : String(err)) +
          "; local rules stay active",
      });
    } finally {
      loading = null;
    }
  })();
  return loading;
}


const KICK_IDLE_POLL_MS = 250;
let kickTimer: ReturnType<typeof setTimeout> | null = null;

function kickListLoad(force = false): void {
  if (kickTimer !== null) return;
  let quiet = 0;
  const poll = () => {
    kickTimer = null;
    if (loading || !fetchLists || ((engine || wasmEngine) && !force) || Date.now() < retryAt) return;
    if (!firstStreamSettled() || loadInflight() > 0 || activeStreams() > 0) {
      quiet = 0;
      kickTimer = setTimeout(poll, KICK_IDLE_POLL_MS);
      return;
    }
    
    quiet += 1;
    if (quiet < 2) {
      kickTimer = setTimeout(poll, KICK_IDLE_POLL_MS);
      return;
    }
    void loadEngine(force);
  };
  kickTimer = setTimeout(poll, 0);
}


export function configureGhostery(fetcher: typeof fetch): void {
  fetchLists = async (input, init) => {
    const request = typeof Request !== "undefined" && input instanceof Request ? input : null;
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(rawUrl);
    const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
    if (
      url.origin !== LISTS_ORIGIN ||
      url.username ||
      url.password ||
      
      url.port !== new URL(LISTS_ORIGIN).port ||
      !url.pathname.startsWith(LISTS_PATH) ||
      url.search ||
      url.hash ||
      method !== "GET"
    ) {
      throw new TypeError("Ghostery requested an unexpected filter-list URL");
    }
    const response = await fetcher(url.href, { ...init, method: "GET", redirect: "manual" });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error("Ghostery filter-list request did not return a success status");
    }
    return response;
  };
}


export function ghosteryListFetcher(): typeof fetch {
  if (!fetchLists) throw new Error("configureGhostery has not run");
  return fetchLists;
}


export function ghosteryEngine(): FiltersEngine | null {
  return engine;
}


export function ghosteryLoadInProgress(): Promise<void> | null {
  return loading;
}


export function wasmAdblockEngine(): WasmAdblockLike | null {
  return wasmEngine;
}


function dataUrlRedirect(dataUrl: string): GhosteryRedirect | null {
  const comma = dataUrl.indexOf(",");
  if (!dataUrl.startsWith("data:") || comma < 6) return null;
  const parts = dataUrl.slice(5, comma).split(";");
  const payload = dataUrl.slice(comma + 1);
  try {
    const body = parts.includes("base64")
      ? atob(payload)
      : decodeURIComponent(payload);
    return { body, contentType: parts[0] || "text/plain" };
  } catch {
    return null;
  }
}


export function ghosteryBlock(
  url: string,
  type: ResourceType,
  sourceUrl?: string,
  destination?: string,
): GhosteryDecision | null {
  if (!engine && !wasmEngine) {
    
    if (!notLoadedReported) {
      notLoadedReported = true;
      DIAG.emit({
        category: "TRANSPORT",
        cause: "proxy",
        severity: "info",
        stage: "UPSTREAM_REQUEST",
        message: "ghostery filter lists not loaded; adblock matching disabled until a list load succeeds",
        url,
      });
    }
    kickListLoad();
    return null;
  }
  if (Date.now() >= refreshAt) kickListLoad(true);
  if (wasmEngine) {
    
    try {
      const raw = wasmEngine.check_network(url, sourceUrl ?? "", requestType(type, destination), "get");
      if (raw === null) return null;
      const dec = JSON.parse(raw) as { matched?: boolean; redirect?: string | null };
      if (!dec.matched) return null;
      const redirect = dec.redirect ? dataUrlRedirect(dec.redirect) : null;
      let host = "adblock wasm filter";
      try {
        host = new URL(url).hostname || host;
      } catch {
        /* keep the generic label */
      }
      return { host, ...(redirect ? { redirect } : {}) };
    } catch {
      return null;
    }
  }
  
  if (!engine) return null;
  try {
    const result = engine.match(
      GhosteryRequest.fromRawDetails({
        url,
        sourceUrl: sourceUrl ?? "",
        type: requestType(type, destination),
      }),
    );
    if (!result.match) return null;
    return {
      host: result.filter?.getHostname() || "Ghostery network filter",
      ...(result.redirect
        ? { redirect: { body: result.redirect.body, contentType: result.redirect.contentType } }
        : {}),
    };
  } catch {
    return null;
  }
}
