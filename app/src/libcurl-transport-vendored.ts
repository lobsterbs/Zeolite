import { installWispAuthSocket } from "./wisp-auth";
import { DIAG } from "./diag";
import { blobUploadController, type UploadController } from "./upload-stream";



type RawHeaders = Array<[string, string]>;
type TransferrableResponse = {
  body: ReadableStream | ArrayBuffer | Blob | string;
  headers: RawHeaders;
  status: number;
  statusText: string;
};

interface LibcurlClientLike {
  init(): Promise<void>;
  ready: boolean;
  request(
    remote: URL,
    method: string,
    body: BodyInit | null,
    headers: RawHeaders,
    signal: AbortSignal | undefined,
  ): Promise<TransferrableResponse>;
  
  connect(
    url: URL,
    protocols: string[],
    requestHeaders: RawHeaders,
    onopen: (protocol: string, extensions: string) => void,
    onmessage: (data: Blob | ArrayBuffer | string) => void,
    onclose: (code: number, reason: string) => void,
    onerror: (error: string) => void,
  ): [(data: Blob | ArrayBuffer | string) => void, (code: number, reason: string) => void];
}

const MISSING = "zeolite: libcurl transport not vendored (CI step must copy @mercuryworkshop/libcurl-transport dist into app/public/libcurl)";

/* Override for non-standard deployments (rarely needed). */
function moduleUrl(): string {
  const g = globalThis as Record<string, unknown>;
  if (typeof g.__ZL_LIBCURL_URL__ === "string") return g.__ZL_LIBCURL_URL__ as string;
  
  return new URL("libcurl/index.mjs", self.location.origin + "/").href;
}


export const LIBCURL_CONNECTIONS = [64, 48, 8] as const;

let client: LibcurlClientLike | null = null;
let initPromise: Promise<void> | null = null;


let wispGeneration = 0;


export function bustWispUrl(url: string, generation: number): string {
  if (generation <= 0) return url;
  const base = url.endsWith("/") ? url : url + "/";
  const sep = base.includes("?") ? "&" : "?";
  return base + sep + "zlG=" + generation + "/";
}



export type TransportEngine = "libcurl" | "epoxy";

const ENGINE_DEFAULT: TransportEngine =
  ((globalThis as typeof globalThis & { __ZL_TRANSPORT__?: string }).__ZL_TRANSPORT__ === "epoxy")
    ? "epoxy"
    : "libcurl";

let engine: TransportEngine = ENGINE_DEFAULT;


export function setEngine(e: TransportEngine): void {
  if (e !== "libcurl" && e !== "epoxy") {
    throw new Error("zeolite: unknown transport engine " + String(e));
  }
  engine = e;
}


export function currentEngine(): TransportEngine {
  return engine;
}

const EPOXY_MISSING = "zeolite: epoxy transport not vendored (CI must copy @mercuryworkshop/epoxy-tls full/ into app/public/epoxy)";

function epoxyModuleUrl(): string {
  const g = globalThis as Record<string, unknown>;
  if (typeof g.__ZL_EPOXY_URL__ === "string") return g.__ZL_EPOXY_URL__ as string;
  return new URL("epoxy/epoxy.js", self.location.origin + "/").href;
}

function epoxyWasmUrl(): string {
  return new URL("epoxy/epoxy.wasm", self.location.origin + "/").href;
}


export function stripEsmExports(src: string, metaUrl: string): string {
  return src
    .replace(/\bexport\s+default\s+/g, "")
    .replace(/\bexport\s+\{/g, "{")
    .replace(/\bexport\s+(?=(?:async\s+)?(?:function|class|const|let|var)\b)/g, "")
    .replace(/import\.meta\.url/g, JSON.stringify(metaUrl));
}


export function inlineDataImports(src: string): string {
  return src.replace(
    /import\s*\{[^}]*\}\s*from\s*(["'])data:text\/javascript;base64,([A-Za-z0-9+/=]*)\1\s*;?/g,
    (_match: string, _quote: string, b64: string) => atob(b64),
  );
}

interface EpoxySocketLike {
  send(data: string | ArrayBuffer): Promise<void>;
  close(code: number, reason: string): Promise<void>;
}

interface EpoxyFetchClient {
  fetch(url: string, options: object): Promise<Response>;
  connect_websocket?(
    handlers: unknown,
    url: string,
    protocols: string[],
    headers: Record<string, string>,
  ): Promise<EpoxySocketLike>;
}

interface EpoxyClientOptionsLike {
  wisp_v2: boolean;
  user_agent: string;
  
  identity?: number;
}

interface EpoxyHandlersCtor {
  new (
    onopen: () => void,
    onclose: () => void,
    onerror: (err: unknown) => void,
    onmessage: (data: string | Uint8Array) => void,
  ): unknown;
}

interface EpoxyModule {
  init?: (o: { module_or_path: string | WebAssembly.Module }) => Promise<void>;
  EpoxyClient?: new (transport: string, options: EpoxyClientOptionsLike) => EpoxyFetchClient;
  EpoxyClientOptions?: new () => EpoxyClientOptionsLike;
  EpoxyHandlers?: EpoxyHandlersCtor;
}


export function epoxyRawHeadersToPairs(raw: unknown): RawHeaders {
  const pairs: RawHeaders = [];
  if (!raw || typeof raw !== "object") return pairs;
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "string") pairs.push([name, value]);
    else if (Array.isArray(value)) {
      for (const v of value) if (typeof v === "string") pairs.push([name, v]);
    }
  }
  return pairs;
}


export function epoxyFetchOptions(init?: RequestInit): Record<string, unknown> {
  const headers: Record<string, string> = {};
  if (init?.headers) {
    const h = new Headers(init.headers as HeadersInit);
    h.forEach((value, key) => {
      headers[key] = value;
    });
  }
  return {
    method: (init?.method ?? "GET").toUpperCase(),
    headers,
    body: init?.body ?? null,
    redirect: "manual",
  };
}


async function epoxyPayload(data: unknown): Promise<string | ArrayBuffer> {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return data;
  if (ArrayBuffer.isView(data)) {
    const view = data as ArrayBufferView;
    return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer;
  }
  if (data instanceof Blob) return (await data.arrayBuffer()) as ArrayBuffer;
  throw new Error("zeolite: epoxy ws payload must be string or binary");
}


export function epoxyWsHandle(
  h: WsHandlers,
  handlersCtor: EpoxyHandlersCtor,
  connect: (constructed: unknown, url: string, protocols: string[], headers: Record<string, string>) => Promise<EpoxySocketLike>,
  url: string,
  protocols: string[],
  requestHeaders: RawHeaders,
): WsHandle {
  let errored = false;
  let closed = false;
  let sock: EpoxySocketLike | null = null;
  const pending: Array<string | ArrayBuffer> = [];
  const headers: Record<string, string> = Object.fromEntries(requestHeaders) as Record<string, string>;
  const constructed = new handlersCtor(
    () => h.onopen(""),
    () => h.onclose(errored ? 1006 : 1000, ""),
    (err) => {
      errored = true;
      h.onerror(String(err));
    },
    (data) => h.onmessage(data instanceof Uint8Array ? (data.slice().buffer as ArrayBuffer) : data),
  );
  connect(constructed, url, protocols, headers)
    .then((s) => {
      sock = s;
      if (closed) {
        void s.close(1000, "").catch(() => undefined);
        return;
      }
      for (const d of pending.splice(0)) {
        void s.send(d).catch((err) => {
          errored = true;
          h.onerror(String(err));
        });
      }
    })
    .catch((err) => {
      errored = true;
      h.onerror(String(err));
    });
  return {
    send(data) {
      void epoxyPayload(data)
        .then((p) => {
          if (sock) {
            void sock.send(p).catch((err) => {
              errored = true;
              h.onerror(String(err));
            });
          } else if (!closed) {
            pending.push(p);
          }
        })
        .catch((err) => {
          errored = true;
          h.onerror(String(err));
        });
    },
    close(code, reason) {
      closed = true;
      if (sock) void sock.close(code, reason ?? "").catch(() => undefined);
    },
  };
}

let epoxyClient: EpoxyFetchClient | null = null;
let epoxyHandlers: EpoxyHandlersCtor | null = null;
let epoxyInitPromise: Promise<void> | null = null;


let epoxyUserAgent = "";


export function epoxyUserAgentValue(): string {
  return epoxyUserAgent;
}




export function epoxyIdentityForUa(ua: string): number {
  if (/Firefox\//.test(ua)) return 2;
  if (/(?:Chrome|Chromium)\//.test(ua)) return 1;
  return 0;
}




export function epoxyIdentityVoiceOf(v: unknown): number | null {
  if (v === "chromium") return 1;
  if (v === "firefox") return 2;
  if (v === "native") return 0;
  return null;
}

/* The pinned voice; null = UA-synced (the default). */
let epoxyIdentityVoice: number | null = null;


let epoxyVoiceFallbackArmed = false;


export function epoxyVoiceFallbackActive(): boolean {
  return epoxyVoiceFallbackArmed;
}


export function epoxyTlsRefusalError(err: unknown): boolean {
  return (
    err instanceof Error &&
    /AlertReceived|(Invalid|Corrupt)Message|PeerMisbehaved/i.test(err.message)
  );
}


export function effectiveEpoxyIdentity(): number {
  return epoxyVoiceFallbackArmed ? 0 : epoxyIdentityVoice ?? 0;
}


export function setEpoxyIdentityVoice(v: number | null): void {
  const next = v === 0 || v === 1 || v === 2 ? v : null;
  if (next === epoxyIdentityVoice) return;
  epoxyIdentityVoice = next;
  epoxyVoiceFallbackArmed = false;
  epoxyClient = null;
  epoxyInitPromise = null;
}


export function setEpoxyUserAgent(ua: unknown): void {
  const next = typeof ua === "string" ? ua : "";
  if (next === epoxyUserAgent) return;
  epoxyUserAgent = next;
  epoxyVoiceFallbackArmed = false;
  epoxyClient = null;
  epoxyInitPromise = null;
}

async function loadEpoxyModule(): Promise<EpoxyModule> {
  const res = await globalThis.fetch(epoxyModuleUrl(), { cache: "no-store" });
  if (!res.ok) throw new Error(EPOXY_MISSING);
  const src = stripEsmExports(inlineDataImports(await res.text()), epoxyWasmUrl());
  const factory = new Function(
    src + "\nreturn { init: typeof __wbg_init === \"function\" ? __wbg_init : undefined, EpoxyClient, EpoxyClientOptions, EpoxyHandlers };",
  );
  return factory() as EpoxyModule;
}

async function getEpoxy(cfg: { websocket: string }): Promise<EpoxyFetchClient> {
  if (epoxyClient) return epoxyClient;
  if (!epoxyInitPromise) {
    epoxyInitPromise = (async () => {
      const mod = await loadEpoxyModule();
      if (!mod.init || !mod.EpoxyClient || !mod.EpoxyClientOptions) {
        throw new Error("zeolite: epoxy bundle exports incomplete (init/EpoxyClient/EpoxyClientOptions)");
      }
      await mod.init({ module_or_path: epoxyWasmUrl() });
      const options = new mod.EpoxyClientOptions();
      options.wisp_v2 = true;
      if (epoxyUserAgent) options.user_agent = epoxyUserAgent;
      
      options.identity = effectiveEpoxyIdentity();
      epoxyClient = new mod.EpoxyClient(cfg.websocket, options);
      epoxyHandlers = mod.EpoxyHandlers ?? null;
    })();
    epoxyInitPromise = epoxyInitPromise.catch((e) => {
      epoxyInitPromise = null;
      throw e;
    });
  }
  await epoxyInitPromise;
  if (!epoxyClient) throw new Error(EPOXY_MISSING);
  return epoxyClient;
}




let bundleUploadSeam = false;


export function uploadStreamingSupported(): boolean {
  return bundleUploadSeam;
}

async function loadBundle(url: string): Promise<{ LibcurlClient?: unknown; default?: unknown }> {
  
  const res = await globalThis.fetch(url, { cache: "no-store" });
  if (!res.ok) throw new Error(MISSING);
  const src = await res.text();
  const tail = src.match(/export\s*\{[^}]*\}\s*;?\s*$/);
  if (!tail || tail.index === undefined) {
    throw new Error("zeolite: vendored libcurl bundle has no trailing export list");
  }
  bundleUploadSeam = src.includes("_http_set_upload_stream") && src.includes("_http_pause");
  const body = src.slice(0, tail.index);
  const factory = new Function(`${body}\nreturn { LibcurlClient, default: LibcurlClient };`);
  return factory() as { LibcurlClient?: unknown; default?: unknown };
}


interface StreamResponseThis {
  
  __zl_req_method?: unknown;
  create_request(
    url: string,
    data: (chunk: Uint8Array) => void,
    end: (error: number) => void,
    headers: (chunk: Uint8Array) => void,
  ): unknown;
}

function patchedStreamResponse(
  this: StreamResponseThis,
  url: string,
  headers_callback: (stream: ReadableStream) => void,
  end_callback: (error: number) => void,
  abort_signal: AbortSignal | undefined,
): unknown {
  let stream_controller: ReadableStreamDefaultController | undefined;
  let aborted = false;
  let headers_received = false;
  let raw_header_text = "";
  
  const pending: Uint8Array[] = [];
  const flushPending = (all: boolean) => {
    while (pending.length > 0 && (all || (stream_controller?.desiredSize ?? 1) > 0)) {
      const chunk = pending.shift() as Uint8Array;
      try {
        stream_controller?.enqueue(chunk);
      } catch {
        pending.length = 0;
        return;
      }
    }
  };
  const stream = new ReadableStream(
    {
      start(controller) {
        stream_controller = controller;
      },
      pull() {
        flushPending(false);
      },
      
      cancel() {
        if (aborted) return;
        aborted = true;
        pending.length = 0;
        end_callback(-1);
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: 65536 }),
  );
  
  const reqMethod = String(this.__zl_req_method ?? "GET").toUpperCase();
  
  const collect_header_text = (chunk: Uint8Array) => {
    let text = "";
    for (let i = 0; i < chunk.length; i++) {
      text += String.fromCharCode(chunk[i]);
    }
    raw_header_text += text;
    
    if (headers_received) return;
    const blocks = raw_header_text.split("\r\n\r\n");
    
    if (blocks.length < 2) return;
    const statusMatch = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(
      blocks[blocks.length - 2],
    );
    if (!statusMatch) return;
    const status = Number(statusMatch[1]);
    if (
      status !== 204 &&
      status !== 304 &&
      !(reqMethod === "HEAD" && status >= 200)
    ) {
      return;
    }
    headers_received = true;
    let surfaced = false;
    try {
      
      headers_callback(null as unknown as ReadableStream);
      surfaced = true;
    } catch {
      
      try {
        headers_callback(stream);
        surfaced = true;
      } catch {
        
      }
    }
    if (surfaced) {
      try {
        stream_controller?.close();
      } catch {
        /* already closed or errored */
      }
    } else {
      headers_received = false;
    }
  };
  const real_data_callback = (new_data: Uint8Array) => {
    if (!headers_received) {
      headers_received = true;
      headers_callback(stream);
    }
    
    if (pending.length > 0 || (stream_controller?.desiredSize ?? 1) <= 0) {
      pending.push(new_data);
      return;
    }
    try {
      stream_controller?.enqueue(new_data);
    } catch (e) {
      
      if (aborted) return;
      aborted = true;
      if (e instanceof TypeError) {
        end_callback(-1);
      } else {
        throw e;
      }
    }
  };
  
  const closeDelimited = () => {
    const lower = "\r\n" + raw_header_text.toLowerCase();
    const has_length = /(?:^|\r\n)content-length:/.test(lower);
    const length_zero = /(?:^|\r\n)content-length:\s*0(?:\r|$)/.test(lower);
    const has_chunked = /(?:^|\r\n)transfer-encoding:/.test(lower);
    return !has_chunked && (!has_length || length_zero);
  };
  const real_end_callback = (error: number) => {
    if (!headers_received && error === 56) {
      
      if (closeDelimited()) {
        headers_received = true;
        try {
          headers_callback(stream);
        } catch {
          
        }
      }
    }
    if (!headers_received && error === 0) {
      headers_received = true;
      headers_callback(stream);
    }
    
    if (headers_received && error !== 0 && !(error === 56 && closeDelimited())) {
      try {
        stream_controller?.error(
          new TypeError("upstream transport error " + error + " mid-body"),
        );
      } catch {
        /* already closed or errored */
      }
    } else {
      
      flushPending(true);
      try {
        stream_controller?.close();
      } catch {
        /* already closed or errored */
      }
    }
    end_callback(error);
  };
  if (abort_signal instanceof AbortSignal) {
    abort_signal.addEventListener("abort", () => {
      if (aborted) return;
      aborted = true;
      if (headers_received) {
        try {
          stream_controller?.error("The operation was aborted.");
        } catch {
          
        }
      }
      real_end_callback(-1);
    });
  }
  return this.create_request(
    url,
    real_data_callback,
    real_end_callback,
    collect_header_text,
  );
}


export function applyTransportEOF(session: object): boolean {
  const proto = Object.getPrototypeOf(Object.getPrototypeOf(session)) as
    | { stream_response?: unknown; __zl_eof_patched?: boolean }
    | null;
  if (!proto || typeof proto.stream_response !== "function") return false;
  
  const httpProto = Object.getPrototypeOf(session) as
    | {
        request_async?: unknown;
        __zl_method_patched?: boolean;
      }
    | null;
  if (!httpProto || typeof httpProto.request_async !== "function") {
    return false;
  }
  if (proto.__zl_eof_patched && httpProto.__zl_method_patched) return true;
  const orig = httpProto.request_async as (
    this: { __zl_req_method?: string },
    url: string,
    params: { method?: string },
    body: unknown,
  ) => Promise<unknown>;
  proto.stream_response = patchedStreamResponse;
  proto.__zl_eof_patched = true;
  httpProto.request_async = function (
    this: { __zl_req_method?: string },
    url: string,
    params: { method?: string },
    body: unknown,
  ): Promise<unknown> {
    
    this.__zl_req_method = String(params?.method ?? "GET").toUpperCase();
    try {
      return orig.call(this, url, params, body);
    } finally {
      this.__zl_req_method = "GET";
    }
  };
  httpProto.__zl_method_patched = true;
  return true;
}

async function getClient(cfg: { websocket: string }): Promise<LibcurlClientLike> {
  if (client && client.ready) return client;
  if (!initPromise) {
    initPromise = (async () => {
      let mod: { LibcurlClient?: unknown; default?: unknown };
      try {
        mod = await loadBundle(moduleUrl());
      } catch {
        initPromise = null;
        throw new Error(MISSING);
      }
      const Ctor = (mod.LibcurlClient ?? mod.default) as
        | (new (o: { wisp: string; websocket?: string; connections?: number[] }) => LibcurlClientLike)
        | undefined;
      if (typeof Ctor !== "function") {
        initPromise = null;
        throw new Error("zeolite: vendored libcurl bundle exports no LibcurlClient");
      }
      
      const wispUrl = bustWispUrl(cfg.websocket, wispGeneration);
      const c = new Ctor({ wisp: wispUrl, websocket: wispUrl, connections: [...LIBCURL_CONNECTIONS] });
      await c.init();
      
      const session = (c as LibcurlClientLike & { session?: unknown }).session;
      if (!session || !applyTransportEOF(session)) {
        initPromise = null;
        throw new Error(
          "zeolite: transport seam missing (CurlSession.stream_response not found; libcurl.js layout changed)",
        );
      }
      client = c;
    })();
  }
  await initPromise;
  if (!client) throw new Error(MISSING);
  return client;
}


import { setTransportState, transportState } from "./transport-lifecycle";
import { decodeTransportResponse } from "./transport-body";


const CONNECT_CLASS_RE =
  /websocket did not open|failed sending data|failure when receiving data|server returned nothing|error code (?:7|35|52|55|56)\b|muxtaskended|multiplexor task ended|wisp transport already closed|failed to (?:send|receive) multiplexor message|websocket implementation error: websocket closed/i;

export function isConnectClassError(err: unknown): boolean {
  
  
  if (err instanceof Error && err.name === "RuntimeError") return true;
  return (
    CONNECT_CLASS_RE.test(String(err)) ||
    /memory access out of bounds|out of bounds memory access|unreachable executed/i.test(String(err))
  );
}


export function reset(): void {
  if (transportState() === "connecting" || transportState() === "connected") {
    setTransportState("dead", "singleton reset");
  }
  
  wispGeneration++;
  
  liveWisp.clear();
  client = null;
  initPromise = null;
  epoxyClient = null;
  epoxyInitPromise = null;
}



let altClient: LibcurlClientLike | null = null;
let altInitPromise: Promise<void> | null = null;
let altUrl: string | null = null;

let altGeneration = 0;


export function altRegister(url: string): void {
  if (typeof url !== "string") return;
  if (url !== "" && !url.startsWith("ws://") && !url.startsWith("wss://")) return;
  const next = url === "" ? null : url.endsWith("/") ? url : url + "/";
  if (next === altUrl) return;
  altUrl = next;
  
  altGeneration++;
  altClient = null;
  altInitPromise = null;
}

/** #168: whether a public wisp endpoint is announced. */
export function altConfigured(): boolean {
  return altUrl !== null;
}


export function altEndpoint(): string | null {
  return altUrl;
}


export function altStateForTests(): { url: string | null; generation: number } {
  return { url: altUrl, generation: altGeneration };
}


export function altReset(): void {
  
  altGeneration++;
  altClient = null;
  altInitPromise = null;
}

async function ensureAlt(): Promise<LibcurlClientLike> {
  if (altClient && altClient.ready) return altClient;
  const url = altUrl;
  if (!url) throw new Error("zeolite: wisp route without an announced public endpoint (zl:wispRegister)");
  if (!altInitPromise) {
    altInitPromise = (async () => {
      let mod: { LibcurlClient?: unknown; default?: unknown };
      try {
        mod = await loadBundle(moduleUrl());
      } catch {
        altInitPromise = null;
        throw new Error(MISSING);
      }
      const Ctor = (mod.LibcurlClient ?? mod.default) as
        | (new (o: { wisp: string; websocket?: string; connections?: number[] }) => LibcurlClientLike)
        | undefined;
      if (typeof Ctor !== "function") {
        altInitPromise = null;
        throw new Error("zeolite: vendored libcurl bundle exports no LibcurlClient");
      }
      
      const wispUrl = bustWispUrl(url, altGeneration);
      const c = new Ctor({ wisp: wispUrl, websocket: wispUrl, connections: [...LIBCURL_CONNECTIONS] });
      await c.init();
      const session = (c as LibcurlClientLike & { session?: unknown }).session;
      if (!session || !applyTransportEOF(session)) {
        altInitPromise = null;
        throw new Error(
          "zeolite: transport seam missing (CurlSession.stream_response not found; libcurl.js layout changed)",
        );
      }
      altClient = c;
    })();
  }
  await altInitPromise;
  if (!altClient) throw new Error(MISSING);
  return altClient;
}


const POOLED_IDEMPOTENT = /^(GET|HEAD|OPTIONS|PUT|DELETE|TRACE)$/;


const BODY_EXPECTING_METHOD = /^(POST|PUT|PATCH|DELETE)$/;



function bodyLengthOf(body: BodyInit | null): number | null {
  if (body == null) return 0;
  if (typeof body === "string") return new TextEncoder().encode(body).length;
  if (body instanceof ArrayBuffer) return body.byteLength;
  if (ArrayBuffer.isView(body)) return body.byteLength;
  if (body instanceof Blob) return body.size;
  if (body instanceof URLSearchParams) return body.toString().length;
  return null; /* ReadableStream and anything else: length unknown here */
}

export function contentLengthHeader(
  method: string,
  headers: RawHeaders,
  body: BodyInit | null,
  uploadArmed: boolean,
): [string, string] | null {
  if (!BODY_EXPECTING_METHOD.test(method.toUpperCase())) return null;
  if (uploadArmed) return null;
  for (const [k] of headers) if (k.toLowerCase() === "content-length") return null;
  const len = bodyLengthOf(body);
  return len === null ? null : ["content-length", String(len)];
}


export function emptyBodyLengthHeader(
  method: string,
  headers: RawHeaders,
  body: BodyInit | null,
  uploadArmed: boolean,
): [string, string] | null {
  const h = contentLengthHeader(method, headers, body, uploadArmed);
  return h !== null && h[1] === "0" ? h : null;
}


const WIRE_HEADER_ORDER = [
  "accept",
  "accept-encoding",
  "accept-language",
  "cache-control",
  "content-length",
  "content-type",
  "cookie",
  "origin",
  "priority",
  "referer",
  "sec-ch-ua",
  "sec-ch-ua-mobile",
  "sec-ch-ua-platform",
  "sec-ch-ua-arch",
  "sec-ch-ua-bitness",
  "sec-ch-ua-form-factors",
  "sec-ch-ua-full-version",
  "sec-ch-ua-full-version-list",
  "sec-ch-ua-model",
  "sec-ch-ua-platform-version",
  "sec-ch-ua-wow64",
  "sec-fetch-site",
  "sec-fetch-mode",
  "sec-fetch-dest",
  "sec-fetch-user",
  "sec-fetch-storage-access",
  "upgrade-insecure-requests",
  "user-agent",
];

export function orderWireHeaders(headers: RawHeaders): RawHeaders {
  const rank = (name: string): number => {
    if (name.startsWith(":")) return -1;
    const i = WIRE_HEADER_ORDER.indexOf(name.toLowerCase());
    return i === -1 ? WIRE_HEADER_ORDER.length : i;
  };
  return headers
    .map((pair, i) => ({ pair, i }))
    .sort((a, b) => rank(a.pair[0]) - rank(b.pair[0]) || a.i - b.i)
    .map((x) => x.pair);
}

interface FreshSession {
  fetch(url: string, params: Record<string, unknown>): Promise<Response & { raw_headers?: RawHeaders }>;
  close_now(): void;
}
type FreshSessionCtor = new (options: Record<string, unknown>) => FreshSession;


function curlParams(
  remote: URL,
  method: string,
  headersObj: Record<string, string>,
  body: BodyInit | null,
  signal: AbortSignal | undefined,
  upload?: UploadController,
): Record<string, unknown> {
  const params: Record<string, unknown> = { method, headers: headersObj, body, redirect: "manual", signal };
  if (remote.protocol === "http:") params._libcurl_http_version = 1.1;
  
  if (upload) params.upload = upload;
  return params;
}


export async function libcurlRequest(
  c: LibcurlClientLike,
  remote: URL,
  method: string,
  body: BodyInit | null,
  headers: RawHeaders,
  signal: AbortSignal | undefined,
): Promise<TransferrableResponse> {
  
  const upload = body instanceof Blob && bundleUploadSeam
    ? blobUploadController(body)
    : undefined;
  
  const lenHeader = contentLengthHeader(method, headers, body, upload !== undefined);
  const wireHeaders = orderWireHeaders(lenHeader !== null ? [...headers, lenHeader] : headers);
  const pooled = (c as LibcurlClientLike & { session?: unknown }).session as
    | { close_now?: unknown; options?: Record<string, unknown>; constructor?: unknown }
    | undefined;
  
  if (
    POOLED_IDEMPOTENT.test(method) ||
    !pooled ||
    typeof pooled.close_now !== "function" ||
    typeof pooled.constructor !== "function"
  ) {
    
    const pooledSession = pooled as unknown as FreshSession | undefined;
    if (
      remote.protocol === "http:" &&
      pooledSession &&
      typeof pooledSession.fetch === "function"
    ) {
      const headersObj: Record<string, string> = {};
      for (const [key, value] of wireHeaders) headersObj[key] = value;
      const payload = await pooledSession.fetch(
        remote.href,
        curlParams(remote, method, headersObj, body, signal, upload),
      );
      return {
        body: payload.body as TransferrableResponse["body"],
        headers: payload.raw_headers ?? [],
        status: payload.status,
        statusText: payload.statusText,
      };
    }
    
    if (body instanceof Blob) body = await body.arrayBuffer();
    return c.request(remote, method, body, wireHeaders, signal);
  }
  const Ctor = pooled.constructor as FreshSessionCtor;
  const session = new Ctor({ proxy: pooled.options?.proxy });
  let payload: Response & { raw_headers?: RawHeaders };
  try {
    const headersObj: Record<string, string> = {};
    for (const [key, value] of wireHeaders) headersObj[key] = value;
    
    payload = await session.fetch(remote.href, curlParams(remote, method, headersObj, body, signal, upload));
  } catch (err) {
    session.close_now();
    throw err;
  }
  let outBody: unknown = payload.body;
  if (!payload.body) {
    session.close_now();
  } else {
    let closed = false;
    const close = (): void => {
      if (!closed) {
        closed = true;
        session.close_now();
      }
    };
    type CloseableTransformer = Transformer<Uint8Array, Uint8Array> & { cancel?: () => void };
    const transformer: CloseableTransformer = {
      flush() {
        close();
      },
      cancel() {
        close();
      },
    };
    outBody = (payload.body as ReadableStream).pipeThrough(
      new TransformStream(transformer),
    );
  }
  return {
    body: outBody as TransferrableResponse["body"],
    headers: payload.raw_headers ?? [],
    status: payload.status,
    statusText: payload.statusText,
  };
}


export async function altFetch(url: string, init?: RequestInit): Promise<Response> {
  const c = await ensureAlt();
  const method = (init?.method ?? "GET").toUpperCase();
  const headers: RawHeaders = [];
  if (init?.headers) {
    const h = new Headers(init.headers as HeadersInit);
    h.forEach((value, key) => {
      headers.push([key, value]);
    });
  }
  const res = await libcurlRequest(c, new URL(url), method, init?.body ?? null, headers, init?.signal ?? undefined);
  const h2 = new Headers();
  for (const [k, v] of res.headers) h2.append(k, v);
  const nullBody = res.status === 204 || res.status === 304;
  const resp = new Response(nullBody ? null : (res.body as BodyInit | null), {
    status: res.status,
    statusText: res.statusText,
    headers: h2,
  });
  (resp as Response & { rawHeaders?: RawHeaders }).rawHeaders = res.headers;
  return decodeTransportResponse(resp);
}




export function reconnectDelay(attempt: number): number {
  return Math.min(1000 * Math.pow(2, Math.max(0, attempt)), 60000);
}

interface WatcherGlobal {
  WebSocket?: typeof WebSocket;
  location?: { href: string };
}

const WATCH_FLAG = "__zlWispWatch";
const liveWisp = new Set<WebSocket>();
let lastCfg: { websocket: string } | null = null;
let reconnectAttempt = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleReconnect(): void {
  if (reconnectTimer !== null) return; // one timer at most
  const delay = reconnectDelay(reconnectAttempt++);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    
    if (!lastCfg || liveWisp.size > 0) return;
    reset();
    init(lastCfg).catch(scheduleReconnect);
  }, delay);
}


export function installWispWatcher(g: WatcherGlobal = globalThis as WatcherGlobal): void {
  const Orig = g.WebSocket;
  if (!Orig || (Orig as unknown as Record<string, unknown>)[WATCH_FLAG]) return;
  class ZlWispWebSocket extends Orig {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      try {
        const base = g.location?.href ?? "https://localhost/";
        const target = new URL(String(url), base);
        const wisp = lastCfg ? new URL(lastCfg.websocket, base) : null;
        if (!wisp || target.origin !== wisp.origin || target.pathname !== wisp.pathname) return;
        liveWisp.add(this);
        this.addEventListener("open", () => {
          reconnectAttempt = 0; // healthy again: backoff restarts from 1s
          setTransportState("connected", "wisp socket open");
        });
        this.addEventListener("close", () => {
          liveWisp.delete(this);
          if (liveWisp.size === 0) {
            setTransportState("dead", "last wisp socket closed");
            if (lastCfg) scheduleReconnect();
          }
        });
      } catch {
        /* not a parseable URL: none of our business */
      }
    }
  }
  (ZlWispWebSocket as unknown as Record<string, unknown>)[WATCH_FLAG] = true;
  g.WebSocket = ZlWispWebSocket as typeof WebSocket;
}

installWispWatcher();


installWispAuthSocket();



export function isStreamZeroClose(b: Uint8Array): boolean {
  return b.length >= 5 && b[0] === 4 && b[1] === 0 && b[2] === 0 && b[3] === 0 && b[4] === 0;
}

const CLOSE_GUARD_FLAG = "__zlWispCloseGuard";

interface CloseGuardGlobal {
  WebSocket?: typeof WebSocket;
  location?: { href: string };
}


function closeGuardBytes(d: unknown): Uint8Array | null {
  if (d instanceof ArrayBuffer) return new Uint8Array(d);
  if (ArrayBuffer.isView(d)) {
    const v = d as ArrayBufferView;
    return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  }
  return null;
}


export function installWispCloseGuard(g: CloseGuardGlobal = globalThis as CloseGuardGlobal): void {
  const Orig = g.WebSocket;
  if (!Orig || (Orig as unknown as Record<string, unknown>)[CLOSE_GUARD_FLAG]) return;
  class ZlWispCloseGuardWebSocket extends Orig {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      try {
        
        if (engine !== "libcurl") return;
        const base = g.location?.href ?? "https://localhost/";
        const target = new URL(String(url), base);
        const sameEndpoint = (raw: string | null): boolean => {
          if (!raw) return false;
          const p = new URL(raw, base);
          return target.origin === p.origin && target.pathname === p.pathname;
        };
        if (!sameEndpoint(lastCfg?.websocket ?? null) && !sameEndpoint(altUrl)) return;
        
        this.addEventListener("message", (ev: MessageEvent) => {
          const bytes = closeGuardBytes(ev.data);
          if (bytes !== null && isStreamZeroClose(bytes)) {
            ev.stopImmediatePropagation();
          }
        });
      } catch {
        /* not a parseable URL: none of our business */
      }
    }
  }
  (ZlWispCloseGuardWebSocket as unknown as Record<string, unknown>)[CLOSE_GUARD_FLAG] = true;
  g.WebSocket = ZlWispCloseGuardWebSocket as typeof WebSocket;
}

installWispCloseGuard();

export async function init(cfg: { websocket: string }): Promise<void> {
  lastCfg = cfg;
  setTransportState("connecting", "init " + engine);
  try {
    if (engine === "epoxy") {
      await getEpoxy(cfg);
    } else {
      await getClient(cfg);
    }
  } catch (err) {
    setTransportState("dead", "init failed");
    throw err;
  }
  setTransportState("connected", "init ok " + engine);
}

export async function fetch(url: string, init?: RequestInit): Promise<Response> {
  if (engine === "epoxy") {
    
    if (!epoxyClient && lastCfg) await getEpoxy(lastCfg);
    if (!epoxyClient) throw new Error("zeolite: transport not initialized (call init first)");
    const clientFetch = async (): Promise<Response & { rawHeaders?: unknown }> => {
      if (!epoxyClient && lastCfg) await getEpoxy(lastCfg);
      if (!epoxyClient) throw new Error("zeolite: transport not initialized (call init first)");
      return (await epoxyClient.fetch(
        url,
        epoxyFetchOptions(init),
      )) as Response & { rawHeaders?: unknown };
    };
    
    let res: Response & { rawHeaders?: unknown };
    try {
      res = await clientFetch();
    } catch (err) {
      if (epoxyIdentityVoice !== null || epoxyVoiceFallbackArmed || !epoxyTlsRefusalError(err)) throw err;
      
      if (effectiveEpoxyIdentity() === 0) throw err;
      epoxyVoiceFallbackArmed = true;
      epoxyClient = null;
      epoxyInitPromise = null;
      DIAG.emit({
        category: "TRANSPORT",
        severity: "warning",
        stage: "UPSTREAM_REQUEST",
        deliveryState: "definitely-not-delivered",
        deliveryTransport: "wisp",
        message:
          "TLS voice refused; auto-fallback to native: " +
          (err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 80)),
      });
      res = await clientFetch();
    }
    
    const pairs = epoxyRawHeadersToPairs((res as Response & { rawHeaders?: unknown }).rawHeaders);
    const h = new Headers();
    for (const [k, v] of pairs) h.append(k, v);
    const resp = new Response(res.body as BodyInit | null, {
      status: res.status,
      statusText: res.statusText,
      headers: h,
    });
    (resp as Response & { rawHeaders?: RawHeaders }).rawHeaders = pairs;
    return decodeTransportResponse(resp);
  }
  if (!client) throw new Error("zeolite: transport not initialized (call init first)");
  const c = client;
  const method = (init?.method ?? "GET").toUpperCase();
  const headers: RawHeaders = [];
  if (init?.headers) {
    const h = new Headers(init.headers as HeadersInit);
    h.forEach((value, key) => {
      headers.push([key, value]);
    });
  }
  const signal = init?.signal ?? undefined;
  const res = await libcurlRequest(c, new URL(url), method, init?.body ?? null, headers, signal);
  const h2 = new Headers();
  for (const [k, v] of res.headers) h2.append(k, v);
  
  const nullBody = res.status === 204 || res.status === 304;
  const resp = new Response(nullBody ? null : (res.body as BodyInit | null), {
    status: res.status,
    statusText: res.statusText,
    headers: h2,
  });
  
  (resp as Response & { rawHeaders?: RawHeaders }).rawHeaders = res.headers;
  return decodeTransportResponse(resp);
}


export interface WsHandlers {
  onopen(protocol: string): void;
  onmessage(data: Blob | ArrayBuffer | string): void;
  onclose(code: number, reason: string): void;
  onerror(error: string): void;
}
export interface WsHandle {
  send(data: Blob | ArrayBuffer | string): void;
  close(code: number, reason?: string): void;
}
export function openWebSocket(
  url: string,
  protocols: string[],
  h: WsHandlers,
  requestHeaders: RawHeaders = [],
): WsHandle {
  
  if (engine === "epoxy") {
    if (!epoxyClient) throw new Error(EPOXY_MISSING);
    if (!epoxyHandlers || typeof epoxyClient.connect_websocket !== "function") {
      throw new Error("zeolite: epoxy build has no WebSocket API (vendor the full epoxy variant)");
    }
    const handlers = epoxyHandlers;
    const c = epoxyClient;
    return epoxyWsHandle(
      h,
      handlers,
      (constructed, u, p, hdrs) => c.connect_websocket!(constructed, u, p, hdrs),
      url,
      protocols,
      requestHeaders,
    );
  }
  if (!client) throw new Error(MISSING);
  const [send, close] = client.connect(
    new URL(url),
    protocols,
    requestHeaders,
    (protocol) => h.onopen(protocol),
    (data) => h.onmessage(data),
    (code, reason) => h.onclose(code, reason),
    (error) => h.onerror(error),
  );
  
  return { send, close };
}