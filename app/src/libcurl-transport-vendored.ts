import { installWispAuthSocket } from "./wisp-auth";
import { DIAG } from "./diag";
import { blobUploadController, type UploadController } from "./upload-stream";

/* libcurl-transport adapter (vendored seam).

   The package is AGPL-3.0-only and its dist is 2.1 MB, so it is
   never committed: the CI workflow vendors it (npm i
   @mercuryworkshop/libcurl-transport@2.0.6, copies the dists into
   app/public/libcurl) and the built engine serves it at
   /libcurl/index.mjs. This module loads that bundle at runtime and
   degrades to a clear error when vendoring has not run (the compat
   suite records transport-missing instead of silently passing).

   Why libcurl: a SW cannot terminate TLS, so proxied HTTPS needs a
   client-side engine with a real TLS handshake - the seam where
   fingerprint impersonation applies. AGPL note: anyone serving a
   built engine must honor AGPL-3.0 for the transport and the
   combined work.

   Verified API (dist/index.d.ts, v2.0.6): class LibcurlClient
   { constructor({ wisp, websocket?, proxy?, transport?, connections? });
     init(): Promise<void>; ready: boolean;
     request(remote, method, body, headers, signal?):
       Promise<{ body, headers, status, statusText }> }
   Exported as default and as named LibcurlClient. */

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
  /* WebSocket (verified in dist/index.d.ts v2.0.6): TLS-terminated
     ws over the wisp transport. Returns [send, close]. */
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
  /* The engine origin serves the app, so the vendored bundle sits at
     /libcurl/index.mjs next to the service worker scope. */
  return new URL("libcurl/index.mjs", self.location.origin + "/").href;
}

/* libcurl-transport maps these to HTTPSession.set_connections:
   [active connections, idle connection cache, per-host connections].
   The upstream defaults are [60, 50, 6]; raise per-host parallelism
   modestly while keeping both global pools bounded. */
export const LIBCURL_CONNECTIONS = [64, 48, 8] as const;

let client: LibcurlClientLike | null = null;
let initPromise: Promise<void> | null = null;

/* #133: the vendored bundle keeps a module-level wisp connection
   cache (_wisp_connections) keyed by the wisp URL, so a reset()+
   reinit with the SAME URL silently reuses the wedged WispTransport
   and its half-dead WebSocket out of that cache - the socket never
   fires close, so the #74 watcher cannot see the death either.
   Busting the cache key with a generation query forces a fresh
   transport; the server ignores the query. Generation 0 rides the
   pristine URL (the first init is unchanged), every reset() bumps
   the generation so the next init pays a fresh key. The client
   requires the URL to end in "/", so the generation rides before
   a final slash; the pathname is unchanged, so the watcher's
   origin+pathname match still holds. Rig-verified
   (MAX_STREAMS_PER_CONNECTION=3, 8x25MB burst): a client wedged to
   instant error 7 healed on reinit with a busted URL (fresh
   WebSocket, 200s afterwards). */
let wispGeneration = 0;

/** Wisp connection-cache key bust for generation g (0 = pristine
    URL). Pure, unit-gated in __tests__/transport-select.test.ts. */
export function bustWispUrl(url: string, generation: number): string {
  if (generation <= 0) return url;
  const base = url.endsWith("/") ? url : url + "/";
  const sep = base.includes("?") ? "&" : "?";
  return base + sep + "zlG=" + generation + "/";
}

/* Epoxy engine (issue #64): selectable second TLS/HTTP engine.

   Chosen by deployment (Vite define ZL_TRANSPORT reading
   globalThis.__ZL_TRANSPORT__), by setEngine() before init(), or
   at runtime via zl:transport. Default stays "libcurl".

   Verified against upstream (epoxy-tls 2.1.18-1, lib.rs):
   - @mercuryworkshop/epoxy-tls is AGPL-3.0-only, NOT MIT - no
     license win, the win is payload size and rustls+hyper.
   - The vendored variant is the FULL build (fetch, WS, gzip/
     brotli, HTTP/2); its wasm is fetched lazily, only when epoxy
     is selected, so the default payload is unchanged.
   - EpoxyClient.fetch follows redirects by default; the engine
     surfaces 3xx itself, so the adapter passes
     redirect:"manual" for libcurl parity (the SW owns hops).
   - fetch() defines url/redirected/rawHeaders on the Response;
     rawHeaders maps name -> value | values (set-cookie survives
     past the forbidden-header filter); the adapter rebuilds
     responses with rawHeaders as pairs for the cookie jar.
   - connect_websocket(handlers, url, protocols, headers):
     EpoxyHandlers(onopen, onclose, onerror, onmessage) - order
     differs from libcurl's connect(). No peer close code is
     surfaced: clean close reports 1000, error-close 1006.
   - No AbortSignal in the epoxy fetch options: aborted requests
     run to completion. Honest limit, not faked. */

export type TransportEngine = "libcurl" | "epoxy";

const ENGINE_DEFAULT: TransportEngine =
  ((globalThis as typeof globalThis & { __ZL_TRANSPORT__?: string }).__ZL_TRANSPORT__ === "epoxy")
    ? "epoxy"
    : "libcurl";

let engine: TransportEngine = ENGINE_DEFAULT;

/** Select the TLS/HTTP engine. Takes effect on the next init() call;
    an engine switch mid-session requires a service-worker restart. */
export function setEngine(e: TransportEngine): void {
  if (e !== "libcurl" && e !== "epoxy") {
    throw new Error("zeolite: unknown transport engine " + String(e));
  }
  engine = e;
}

/** Currently selected engine (the one init() would bring up). */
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

/* wasm-bindgen glue is an ES module with INLINE export statements
   (export class/function/const and export default), unlike the libcurl
   bundle's single trailing export list, plus a default-branch
   new URL(..., import.meta.url) that is a SyntaxError inside a Function
   body - and the full build statically imports its wasm-bindgen JS
   helpers from a data: URL module, the same problem class: import
   statements are SyntaxErrors inside a Function body too, and a service
   worker cannot dynamic-import(). inlineDataImports below decodes each
   data: module and splices it in place of the import statement. Strip
   the export keywords and pin import.meta.url to the vendored wasm URL.
   Pure, unit-tested (__tests__/transport-select.test.ts). */
export function stripEsmExports(src: string, metaUrl: string): string {
  return src
    .replace(/\bexport\s+default\s+/g, "")
    .replace(/\bexport\s+\{/g, "{")
    .replace(/\bexport\s+(?=(?:async\s+)?(?:function|class|const|let|var)\b)/g, "")
    .replace(/import\.meta\.url/g, JSON.stringify(metaUrl));
}

/* The full epoxy build imports its wasm-bindgen JS helpers from a
   data: URL module (the "inline helpers" build). import statements
   are SyntaxErrors inside a Function body and a service worker cannot
   dynamic-import(), so decode each data: module and splice its source
   in place of the import statement; stripEsmExports, applied by the
   caller over the combined source, strips the spliced module's export
   keywords. Pure, unit-tested (__tests__/transport-select.test.ts). */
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
  /* 0 native, 1 chromium/brave hello, 2 firefox hello (see
     epoxyIdentityForUa below). Optional so a stock epoxy bundle
     without the seam loads unshaped (native). */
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

/** epoxy's rawHeaders object -> the [name, value] pair list the Zeolite
    cookie jar reads (multi-value names flatten; junk filters out).
    Pure, unit-gated (__tests__/epoxy-adapter.test.ts). */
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

/** Fetch options for the epoxy client, built for libcurl parity: 3xx
    surfaces (redirect "manual"; the SW hop-follower owns redirect
    mapping), method/headers/body passthrough. Pure, unit-gated. */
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

/* WsHandle payloads are whatever the page posted; the epoxy socket
   accepts string or ArrayBuffer. Blob and typed-array views are
   converted once, here. */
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

/** Sync WsHandle over epoxy's async connect_websocket: sends buffer
    until the socket resolves, a close before the socket resolves is
    delivered to it, and the handler order/close-code mapping follows
    the adapter contract documented above. Pure, unit-gated. */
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

/* 2026-11-22 (#708 follow-up): epoxy preloads its own wire default UA
   (an X11 Linux Chrome) into every request that carries no user-agent
   header, and the wisp WS handshake carries the same value; under a
   spoofed fingerprint those requests would wire a contradicting
   identity. The accepted zl:fingerprint profile owns this default
   (control.ts arms it); per-site rule UAs stay per-request - the
   engine's header surgery wins over the client-wide default. Empty
   keeps epoxy's built-in default. */
let epoxyUserAgent = "";

/** Wire-default UA for the epoxy client ("" = epoxy's built-in). */
export function epoxyUserAgentValue(): string {
  return epoxyUserAgent;
}

/* 2026-11-23 (epoxy identity lane): the epoxy transport is vendored
   from the lobsterbs/epoxy-tls fork, whose EpoxyClientOptions.identity
   selects the TLS hello: 0 native (stock rustls), 1 the Chromium /
   Brave wire shape, 2 the Firefox wire shape - ClientHello profiles
   built into the lyrebird-patched rustls the fork vendors. The
   identity is UA-synced: it derives from the same wire-default UA
   the zl:fingerprint profile arms, so the hello can never contradict
   the claimed UA (the #708 UA-default class, carried to the TLS
   layer). Only the armed default wires a shaped hello; an un-armed
   engine keeps the native one, and a stock epoxy bundle without the
   seam ignores the numeric field entirely.
   Honest limits of the wasm artifact, by design: the profile pins
   degrade to the ring provider's offerable subset (9 of the real
   browsers' 15 cipher suites, no X25519MLKEM768 key share), and the
   h2 SETTINGS shape stays hyper's - only the ClientHello is shaped. */

/** Wire-default TLS identity for the epoxy client: 0 native, 1 the
    chromium-family hello, 2 the firefox hello. Pure; unit-gated
    (__tests__/epoxy-identity.test.ts). */
export function epoxyIdentityForUa(ua: string): number {
  if (/Firefox\//.test(ua)) return 2;
  if (/(?:Chrome|Chromium)\//.test(ua)) return 1;
  return 0;
}

/* 2026-11-23 (epoxy TLS voice knob): the zl:fingerprint profile may
   pin the voice explicitly (tlsVoice: "chromium" | "firefox" |
   "native") instead of leaving it UA-synced - the LB transit setting.
   null keeps the UA-synced derivation above. */

/** Parse a settings-side TLS voice string into the wire identity;
    null = UA-synced (also for junk). Pure; unit-gated
    (__tests__/epoxy-identity.test.ts). */
export function epoxyIdentityVoiceOf(v: unknown): number | null {
  if (v === "chromium") return 1;
  if (v === "firefox") return 2;
  if (v === "native") return 0;
  return null;
}

/* The pinned voice; null = UA-synced (the default). */
let epoxyIdentityVoice: number | null = null;

/* 2026-11-25 (TLS-voice fallback lane): when the hello on the wire
   was UA-derived, not explicitly pinned, and the peer or the local
   stack refuses it at the TLS layer, the engine falls back to the
   native hello for the rest of this worker's life instead of failing
   every navigation: the derived voice is a guess, and the guess loses
   to working traffic. An explicitly pinned voice (tlsVoice
   chromium/firefox/native) is a deliberate fidelity choice and keeps
   its honest failure. Sticky by design: one refusal disarms the
   shaped hello until a real voice/UA change re-arms it.
   ponytail: the ceiling is per worker, not per destination - the
   epoxy client multiplexes every host over one profile, so one picky
   server disarms shaping everywhere; per-destination pools are the
   upgrade path. */
let epoxyVoiceFallbackArmed = false;

/** True after the auto-fallback fired (sticky until a voice or UA
    change resets it). */
export function epoxyVoiceFallbackActive(): boolean {
  return epoxyVoiceFallbackArmed;
}

/** True when a rejected epoxy fetch carries a TLS-layer refusal: a
    peer alert (AlertReceived(..)) or a handshake parse failure on
    either side (InvalidMessage / CorruptMessage / PeerMisbehaved -
    the rustls error vocabulary). Connect-class and transport errors
    stay out so the retry cannot burn on unrelated failures. Pure;
    unit-gated (__tests__/tls-voice-fallback.test.ts). */
export function epoxyTlsRefusalError(err: unknown): boolean {
  return (
    err instanceof Error &&
    /AlertReceived|(Invalid|Corrupt)Message|PeerMisbehaved/i.test(err.message)
  );
}

/** The effective wire identity for the next client build.
    #719: an explicitly pinned voice (tlsVoice chromium/firefox/native)
    wins; the UNPINNED default is the native hello (0), not the UA-synced
    derivation. The shipped wasm ring build cannot reach real-browser
    parity (9 of 15 cipher suites, no X25519MLKEM768 key share - a hello
    no real Chrome sends while claiming a Chrome UA), and until a CI gate
    byte-proves the wasm wire against the real-browser fixtures the
    default voice stays native per this issue's acceptance. The
    UA-synced derivation remains available to the TLS-refusal fallback
    classifier below. */
export function effectiveEpoxyIdentity(): number {
  return epoxyVoiceFallbackArmed ? 0 : epoxyIdentityVoice ?? 0;
}

/** Pin or unpin the TLS voice. A real change drops the epoxy
    singletons (same shape as setEpoxyUserAgent) so the next init
    rebuilds on the new hello. */
export function setEpoxyIdentityVoice(v: number | null): void {
  const next = v === 0 || v === 1 || v === 2 ? v : null;
  if (next === epoxyIdentityVoice) return;
  epoxyIdentityVoice = next;
  epoxyVoiceFallbackArmed = false;
  epoxyClient = null;
  epoxyInitPromise = null;
}

/** Set the epoxy wire-default UA. A real change drops the epoxy
    singletons (same shape as reset(), without tearing the libcurl
    client) so the next fetch/init rebuilds on the new default. */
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
      /* TLS voice: an explicitly pinned voice (setEpoxyIdentityVoice,
         from the profile's tlsVoice field) wins; the unpinned default
         is native per #719 (see effectiveEpoxyIdentity). The effective
         value is re-read on every rebuild because both setters drop the
         singletons on a real change. */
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


/* Load the vendored ESM bundle without `import()`.
 *
 * Service workers on Chromium do not support dynamic import() on
 * ServiceWorkerGlobalScope, so `await import(url)` throws a TypeError
 * and every proxied fetch dies. The bundle is a self-contained ESM
 * module whose only export statement is the trailing
 * `export { ... };` list (no import.meta use, no other exports), so:
 * strip that tail and evaluate the module body with a function
 * constructor, returning the named bindings directly. Verified
 * against the real 2.1 MB @mercuryworkshop/libcurl-transport bundle
 * inside a live service worker. */
/* #556: whether the loaded vendored bundle carries the fork's
   streaming upload seam (_http_set_upload_stream + _http_pause). Set
   at bundle load; false until then and for stock bundles. The
   transport-gate workflow greps the same exports in CI, so a bundle
   that loses the seam flips this off and requests fall back to the
   bounded materialized copy instead of failing. */
let bundleUploadSeam = false;

/** #556: Blob/File bodies ride the fork's streaming upload read
    callback instead of the bounded materializeBlobBody copy. */
export function uploadStreamingSupported(): boolean {
  return bundleUploadSeam;
}

async function loadBundle(url: string): Promise<{ LibcurlClient?: unknown; default?: unknown }> {
  /* Module-scope shadowing: this module exports its own fetch(),
   * so a bare fetch() here would recurse into the uninitialized
   * transport and misreport as MISSING. Always pin globalThis. */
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

/* Issue #11: close-delimited empty-body responses.

   libcurl.js 0.7.5 resolves HTTPSession.fetch only when the body
   starts (first chunk) or cleanly ends (error === 0). An
   empty-body response that is close-delimited (no content-length,
   no chunked framing) never produces a body chunk, and the peer
   close maps to curl error 56, so the transport rejects with no
   response object (craigslist root, #11) and the SW redirect-hop
   follower never engages.

   Fix: replace CurlSession.prototype.stream_response at load time
   (a patch on the vendored bundle's own objects; the AGPL artifact
   stays untouched and uncommitted) with a transcription of the
   0.7.5 source plus one change: on error 56 with no body chunk
   surfaced, and only when the received header set declares a
   close-delimited body (no transfer-encoding, content-length
   absent or zero), fire the headers callback first. http.js
   resolves only when a real response exists; genuine
   pre-response failures keep their original rejection.

   Gates: __tests__/transport-patch.test.ts (callback ordering,
   scoping) and the transport-gate workflow (suite/
   transport-diag.mjs, craigslist 302 through a local wisp relay;
   dispatch-only since 2026-10-05, run manually when the
   transport seam changes). */
interface StreamResponseThis {
  /* Stashed by the request_async wrapper (see applyTransportEOF):
     the request method, captured once at the synchronous entry of
     this call. Default "GET" when no wrapper ran (a bare
     stream_response call keeps the pre-patch behavior). */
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
  /* #347: the wasm exposes no pause API, so backpressure is
     queue-level: while the consumer is full (desiredSize <= 0)
     chunks park here and flush on pull. ponytail: the pending
     buffer bounds the stream queue, not the wire transfer - a true
     pause needs an upstream pause hook in the wasm. */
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
      /* #348: consumer cancel aborts the upstream transfer instead
         of leaving it running to completion with its answer
         dropped: end_callback(-1) is the upstream cancel signal
         (same as the enqueue-TypeError path below). */
      cancel() {
        if (aborted) return;
        aborted = true;
        pending.length = 0;
        end_callback(-1);
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: 65536 }),
  );
  /* The request method is not an argument here: request_async hands it
     to the wasm only after this call (via _http_set_options), so the
     request_async wrapper in applyTransportEOF stashes it on the
     session for the synchronous duration of this call. Captured once,
     at entry - nothing can interleave between the stash and this
     synchronous body. */
  const reqMethod = String(this.__zl_req_method ?? "GET").toUpperCase();
  /* Upstream hands the raw header text to a no-op callback; keep
     collecting it (header tokens are ASCII, so latin-1 assembly is
     exact for the framing check below, never decoded as data). */
  const collect_header_text = (chunk: Uint8Array) => {
    let text = "";
    for (let i = 0; i < chunk.length; i++) {
      text += String.fromCharCode(chunk[i]);
    }
    raw_header_text += text;
    /* RFC 9110 bodiless responses (#92/#96): a 204 or 304 response
       ends at the header block - the response IS the headers. The
       wasm curl does not special-case them: with no content-length
       and no chunked framing (the normal shape of a 304) it waits
       for a phantom body until the peer closes the connection, so a
       keep-alive 204/304 stalls the fetch for the server's whole
       keep-alive window (5s on the CI fixture) before the error-56
       salvage in real_end_callback finally surfaces it. Fire the
       headers callback the moment a complete 204/304 block arrives.
       The same framing hole hits HEAD (#92): the wasm sends the
       method as a custom request string, so a HEAD answer that
       declares content-length (the normal HEAD shape) also waits
       for a phantom body until the keep-alive close, and the page
       sees a 502 after the whole window. A HEAD response ends at
       the header block by definition, so any complete HEAD block
       surfaces the same way. Only the LAST complete block counts: a
       followed redirect or an interim 1xx accumulates earlier
       blocks ahead of the final status, and 1xx blocks are never
       terminal (the >= 200 bound excludes them for HEAD). */
    if (headers_received) return;
    const blocks = raw_header_text.split("\r\n\r\n");
    /* the final element is the not-yet-terminated block ("" right
       after a terminator); complete blocks precede it */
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
      /* A Response with a null-body status may not carry a body at
         all - even a closed, empty stream is a body and makes the
         upstream Response construction throw TypeError - so the
         headers callback must receive null, not the stream;
         create_response then builds the only legal shape. The HEAD
         surface passes null for the same reason: the phantom body is
         empty by definition, and an empty stream body would surface
         a "complete" stream the wasm then errors on. */
      headers_callback(null as unknown as ReadableStream);
      surfaced = true;
    } catch {
      /* Bundle-shape fallback: hand over the (closed, empty) stream
         in case a different build accepts it. */
      try {
        headers_callback(stream);
        surfaced = true;
      } catch {
        /* no constructible response (status 0): fall through to the
           end-callback rejection and salvage paths below */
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
    /* #347: park the chunk while the consumer queue is full; the
       stream's pull flushes it once the reader catches up. */
    if (pending.length > 0 || (stream_controller?.desiredSize ?? 1) <= 0) {
      pending.push(new_data);
      return;
    }
    try {
      stream_controller?.enqueue(new_data);
    } catch (e) {
      /* the readable stream has been closed elsewhere, so cancel the
         request (upstream behavior, kept verbatim) */
      if (aborted) return;
      aborted = true;
      if (e instanceof TypeError) {
        end_callback(-1);
      } else {
        throw e;
      }
    }
  };
  /* #180/#11: close-delimited framing check, shared by the error-56
     salvage branch and the mid-body error decision below. */
  const closeDelimited = () => {
    const lower = "\r\n" + raw_header_text.toLowerCase();
    const has_length = /(?:^|\r\n)content-length:/.test(lower);
    const length_zero = /(?:^|\r\n)content-length:\s*0(?:\r|$)/.test(lower);
    const has_chunked = /(?:^|\r\n)transfer-encoding:/.test(lower);
    return !has_chunked && (!has_length || length_zero);
  };
  const real_end_callback = (error: number) => {
    if (!headers_received && error === 56) {
      /* The #11 fix, scoped: RECV_ERROR with the header set already
         delivered and a close-delimited body is end-of-body, not a
         transport failure. Length-delimited bodies (content-length > 0
         or chunked) keep the original rejection: error 56 before their
         framing completed is truncation, and truncation must fail. */
      if (closeDelimited()) {
        headers_received = true;
        try {
          headers_callback(stream);
        } catch {
          /* no constructible response (status 0): keep the original
             rejection below */
        }
      }
    }
    if (!headers_received && error === 0) {
      headers_received = true;
      headers_callback(stream);
    }
    /* #180: a transport error after the headers were delivered must
       not close the body as clean EOF - a truncated response would
       look complete. Error the stream instead. Error 56 with
       close-delimited framing is the #11 end-of-body case and still
       closes cleanly. */
    if (headers_received && error !== 0 && !(error === 56 && closeDelimited())) {
      try {
        stream_controller?.error(
          new TypeError("upstream transport error " + error + " mid-body"),
        );
      } catch {
        /* already closed or errored */
      }
    } else {
      /* #347: nothing parked may be lost on the clean close */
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
          /* already closed (bodiless surface) or errored: the
             stream reached its terminal state, abort is a no-op
             on it */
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

/* Apply the stream_response patch to a live transport session prototype
   chain. Returns true when the seam is (or already was) patched, false
   when the bundle layout changed. */
export function applyTransportEOF(session: object): boolean {
  const proto = Object.getPrototypeOf(Object.getPrototypeOf(session)) as
    | { stream_response?: unknown; __zl_eof_patched?: boolean }
    | null;
  if (!proto || typeof proto.stream_response !== "function") return false;
  /* The HEAD surface needs the request method at stream_response time,
     but the wasm only learns it afterwards (request_async passes it
     through _http_set_options once the handle exists). Wrap
     request_async on the HTTPSession prototype to stash the method on
     the session for the duration of its synchronous body;
     patchedStreamResponse reads and captures it at entry. A missing
     request_async seam is bundle layout drift, same policy as a
     missing stream_response: hard failure. */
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
    /* request_async's body runs synchronously through
       this.stream_response() (a new Promise executor, no await before
       it), so nothing can interleave between this stash and the
       patched capture. Reset afterwards so a later bare
       stream_response call cannot inherit a stale method. */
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
      /* Both option spellings are accepted by the client; passing the
         wisp URL through both is harmless and covers API drift.
         #133: the generation-busted URL busts the bundle's
         module-level connection cache, so a post-reset reinit gets
         a fresh WispTransport instead of the wedged one. */
      const wispUrl = bustWispUrl(cfg.websocket, wispGeneration);
      const c = new Ctor({ wisp: wispUrl, websocket: wispUrl, connections: [...LIBCURL_CONNECTIONS] });
      await c.init();
      /* Issue #11 patch: a missing seam is a hard init failure (the
         transport-gate workflow catches layout drift in CI before any
         deploy). Reset initPromise so a later attempt retries. */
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

/* Issue #74: connect-class failure detection + transport reset. A dead
   or never-opened wisp websocket is transport state, not a destination
   failure. The SW resets the singleton here and retries once instead of
   serving terminal 502s from a poisoned client. Pure surface, unit-gated
   in __tests__/transport-select.test.ts.
   #104: libcurl error 52 (server returned nothing) joins the class.
   An upstream that closed a pooled connection (plain HTTP often sends
   Connection: close) answers the reused connection with an empty
   reply; the reset drops the connection cache so the one retry rides
   a new connection. A genuine empty HTTP response still carries
   status and headers and is never error 52, so the retry cannot mask
   a real answer. */
import { setTransportState, transportState } from "./transport-lifecycle";

/* #133: zeolite-server answers a stream beyond max_streams_per_conn
   with wisp Close(Throttled); the wasm transport surfaces that as
   libcurl error 35 (SSL connect error), and the socket stays half
   dead afterwards - every later request fails instantly with error
   7 and the WebSocket 'close' event never fires, so the #74 watcher
   cannot see it (reproduced against a local zeolite-server with
   MAX_STREAMS_PER_CONNECTION=3: 3 live streams succeed, the 4th+
   pay error 35, then everything pays error 7 with no close event).
   Both signatures join the connect class: the request-time
   reset+retry rides a fresh wisp connection with an empty stream
   table. A genuine TLS/connect failure pays one reset and retry,
   then surfaces honestly.
   #147: the epoxy engine surfaces the same class through its own
   strings: a dead wisp socket fails the pending hyper connect with
   "Wisp(MuxTaskEnded)" ("Multiplexor task ended"), mux send/receive
   reports "failed to (send|receive) multiplexor message", a closed
   shim socket answers "websocket implementation error: websocket
   closed". All connect-class: reset+retry rides a fresh EpoxyClient;
   a connect-stage failure has no body to double-read. Mid-body
   hyper errors ("error reading a body from connection") stay
   unmatched and fail honestly. */
const CONNECT_CLASS_RE =
  /websocket did not open|failed sending data|failure when receiving data|server returned nothing|error code (?:7|35|52|55|56)\b|muxtaskended|multiplexor task ended|wisp transport already closed|failed to (?:send|receive) multiplexor message|websocket implementation error: websocket closed/i;

export function isConnectClassError(err: unknown): boolean {
  /* #514: a wasm trap inside the vendored singleton surfaces as a
     RuntimeError ("memory access out of bounds" and the emscripten
     trap family) and poisons the client's linear memory, so every
     later request on the same client traps too - dead transport
     state exactly like a dropped socket. It joins the connect class:
     the request-time path resets the singleton (one retry when the
     request is replayable, deferred reset otherwise) instead of
     serving the trap to every later fetch and navigation. The message
     arm covers a trap that crossed a boundary stringified. */
  /* instanceof is not enough cross-realm (and RuntimeError is not a
     guaranteed global): match the name too. */
  if (err instanceof Error && err.name === "RuntimeError") return true;
  return (
    CONNECT_CLASS_RE.test(String(err)) ||
    /memory access out of bounds|out of bounds memory access|unreachable executed/i.test(String(err))
  );
}

/** Drop the libcurl/epoxy singletons so the next init() brings up a
    fresh transport with a new wisp websocket. Never throws. */
export function reset(): void {
  if (transportState() === "connecting" || transportState() === "connected") {
    setTransportState("dead", "singleton reset");
  }
  /* #133: bump so the next init() busts the wisp connection-cache
     key (bustWispUrl); a same-URL reinit would silently reuse the
     wedged transport out of the bundle's module-level cache. */
  wispGeneration++;
  /* #133: the wedged socket never fires close, so it would sit in
     the watcher's live set forever and disarm future reconnects.
     The singletons are being dropped here; their sockets are
     abandoned transport state, not live transport state. */
  liveWisp.clear();
  client = null;
  initPromise = null;
  epoxyClient = null;
  epoxyInitPromise = null;
}

/* ---- #168: secondary wisp client (policy route "wisp") -----------
   Hosts a policy rule routes "wisp" ride the engine's own wasm
   transport through a PUBLIC endpoint the embedder announces
   (zl:wispRegister): the deployment's own /wisp/ endpoint keeps
   password auth the wasm client cannot pass, and the brave-search
   class refuses the embedder relay while accepting this ClientHello,
   so wisp-routed hosts need a second LibcurlClient on the announced
   endpoint. The bundle's module-level connection cache keys by URL,
   so the secondary transport is separate from the primary's. Honest
   limits: libcurl engine only (an epoxy secondary would double the
   wasm payload for an engine nobody selected), and no proactive
   socket watcher - the #74 watcher observes the primary endpoint
   only. The caller (transport.ts altWispFetch) owns the deadline
   and the single connect-class retry. */

let altClient: LibcurlClientLike | null = null;
let altInitPromise: Promise<void> | null = null;
let altUrl: string | null = null;
/* 2026-10-15 live brave PoW probes (#168 follow-up): the #133 cache
   wedge applies to the secondary client too. The bundle's
   module-level connection cache keys by wisp URL, so a reinit with
   the SAME url silently reuses the wedged WispTransport and its dead
   socket - the single connect-class retry rode the same dead pool
   and never reached the server (live-verified: no new wisp
   connection, no new TCP stream after the retry). altGeneration busts
   the cache key exactly like wispGeneration does for the primary;
   altReset and every accepted endpoint change bump it. */
let altGeneration = 0;

/** #168: the embedder announces (or, with "", withdraws) the public
    wisp endpoint. A change drops the live secondary client so the
    next wisp-routed fetch re-initializes. Non-ws(s) urls are ignored
    honestly. Never throws. */
export function altRegister(url: string): void {
  if (typeof url !== "string") return;
  if (url !== "" && !url.startsWith("ws://") && !url.startsWith("wss://")) return;
  const next = url === "" ? null : url.endsWith("/") ? url : url + "/";
  if (next === altUrl) return;
  altUrl = next;
  /* #133 parity: a withdraw/re-register or endpoint swap must not
     reuse a cached transport keyed to the (possibly same) URL. */
  altGeneration++;
  altClient = null;
  altInitPromise = null;
}

/** #168: whether a public wisp endpoint is announced. */
export function altConfigured(): boolean {
  return altUrl !== null;
}

/** The normalized announced endpoint, or null: the persistence seam
    (route-config restore) reads it; a withdrawal reads null. */
export function altEndpoint(): string | null {
  return altUrl;
}

/** Test hook: the live secondary-client state (normalized url,
    cache-bust generation). Generation parity with the primary's
    wispGeneration is the seam the #133 fix's tests pin. */
export function altStateForTests(): { url: string | null; generation: number } {
  return { url: altUrl, generation: altGeneration };
}

/** Drop the secondary client so the next wisp-routed fetch
    re-initializes (connect-class failure, tests). Never throws. */
export function altReset(): void {
  /* #133 parity: bust the bundle's connection-cache key so the next
     init rides a fresh WispTransport and a new WebSocket, never the
     wedged cached one. */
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
      /* #133 parity: bust the bundle's connection-cache key so the
         reinit after a reset rides a fresh WispTransport and a new
         WebSocket, never the wedged cached one. */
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

/* ---- #454: fresh-session dispatch for non-idempotent requests -------
   libcurl.js 0.7.5 pools upstream connections per session (each
   HTTPSession is a separate wasm curl multi handle with its own
   connection cache). When a REUSED pooled connection dies before any
   response byte, the wasm's libcurl re-sends the request once on a
   fresh connection REGARDLESS of method (its connection-died-retry
   behavior), so a server that accepts a non-idempotent request and
   then drops the socket commits it twice, and the SW cannot see or
   gate the second dispatch: one adapter call, one error 52. The
   instrumented runs behind suite/e2e/delivery-fault.mjs pinned this.
   The wasm exports no curl_easy_setopt surface, so a per-handle
   CURLOPT_FRESH_CONNECT is unreachable without rebuilding the AGPL
   artifact. The reachable deterministic seam: every non-idempotent
   request gets its own HTTPSession. Its connection cache is empty,
   so the request rides a brand-new connection, and libcurl never
   re-sends a request whose fresh connection died - it surfaces
   error 52 honestly through the same adapter rejection the SW
   already maps to a terminal delivery-unknown. Sessions share the
   bundle's global wisp socket (streams multiplex), so the cost is
   one multi handle per request, closed when the body settles
   (stream flush or cancel) or immediately on a null body. Residual:
   a consumer that neither drains nor cancels the body leaves the
   handle alive; every SW pump consumes or cancels (the #201 cancel
   propagation and the #200 body-stall bound). Idempotent methods
   keep the pooled session and its keep-alive. Parity set:
   transport.ts IDEMPOTENT_METHODS (GET HEAD OPTIONS PUT DELETE
   TRACE). Epoxy pooling is a different wasm and stays unverified;
   the harness covers the libcurl engine only. */
const POOLED_IDEMPOTENT = /^(GET|HEAD|OPTIONS|PUT|DELETE|TRACE)$/;

/** #736: methods whose servers expect a length on the request even when
    the body is empty (Microsoft/IIS-class edges answer 411). */
const BODY_EXPECTING_METHOD = /^(POST|PUT|PATCH|DELETE)$/;

/** #736 + wave-4 wire parity: the vendored fork drives curl with
    CURLOPT_CUSTOMREQUEST and only arms CURLOPT_POSTFIELDS when the JS
    side materialized a non-empty body (vendor javascript/http.js
    create_options keeps body null for a 0-byte buffer), so a POST can
    leave the wire with neither Content-Length nor Transfer-Encoding
    unless the header is passed explicitly (curl CLI proof: "curl -X
    POST" sends no length header, while an explicit "Content-Length"
    is sent verbatim and suppresses curl's own - libcurl never
    duplicates a custom Content-Length). Direct Chrome sends
    content-length on every POST (batchexecute carries its byte length),
    so contentLengthHeader returns the ["content-length", N] pair to
    append when the method expects a body, no content-length is already
    present, the upload seam is not armed (INFILESIZE frames Blob bodies
    itself), and the body length is known at dispatch. Pure; unit-gated
    in __tests__/body-length-header.test.ts. */
/** Byte length of a body whose length is known at dispatch time; null
    for ReadableStream and anything else one-shot. Strings measure UTF-8
    bytes (the wire form), not UTF-16 code units. */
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

/** #736 kept for its existing gate: the zero-length arm only. */
export function emptyBodyLengthHeader(
  method: string,
  headers: RawHeaders,
  body: BodyInit | null,
  uploadArmed: boolean,
): [string, string] | null {
  const h = contentLengthHeader(method, headers, body, uploadArmed);
  return h !== null && h[1] === "0" ? h : null;
}

/* Wave-4 wire parity: Chrome-like emission order for the regular
   headers - pseudo-headers (":method" etc., added by the wasm curl hop
   itself) first, then the canonical Chromium request order (direct
   wire: accept, accept-encoding, content-length, content-type, cookie,
   origin, priority, referer, sec-ch-ua..., sec-fetch-..., user-agent,
   x-...), unknown names last in arrival order. Headers#forEach iterates
   alphabetically, so without this the engine wire order is alphabetical
   where Chrome's is not. Stable; pure; unit-gated in
   __tests__/body-length-header.test.ts. */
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

/** #525: the vendored wasm curl client defaults every request to
    CURLOPT_HTTP_VERSION_2_0 (upstream libcurl.js client/libcurl/http.c),
    which on a cleartext http:// upstream makes curl attempt an h2c
    upgrade: the request leaves with "Upgrade: h2c", "HTTP2-Settings"
    and a Connection header naming them. Strict origins (a Node server
    with an upgrade listener) classify that as a protocol upgrade,
    destroy the socket, and the page dies as an empty-reply 502 -
    reproduced end to end by the #525 computed-sink suite fixture.
    http_set_options parses a "_libcurl_http_version" params key
    (1.1 -> CURLOPT_HTTP_VERSION_1_1), so pin cleartext requests to
    HTTP/1.1; https upstreams keep the default (ALPN negotiates h2
    with no upgrade tokens on the wire). */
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
  /* #556: the fork's streaming upload read callback; the fork ignores
     params.body once the read callback is armed. JSON.stringify drops
     the callback functions and keeps chunkSize/contentLength. */
  if (upload) params.upload = upload;
  return params;
}

/** #454: dispatch one request through a libcurl client, giving
    non-idempotent methods a per-request session (fresh connection,
    no pooled reuse, no libcurl re-send after a connection death).
    Exported for __tests__/fresh-session.test.ts; the SW reaches it
    through fetch() and altFetch(). */
export async function libcurlRequest(
  c: LibcurlClientLike,
  remote: URL,
  method: string,
  body: BodyInit | null,
  headers: RawHeaders,
  signal: AbortSignal | undefined,
): Promise<TransferrableResponse> {
  /* #556: a Blob/File body (the replay spool's shape) rides the fork's
     streaming upload read callback when the bundle supports it: no
     contiguous wasm buffer, so the measured renderer ceiling does not
     apply. Bundles without the seam keep the caller's
     materializeBlobBody bound. */
  const upload = body instanceof Blob && bundleUploadSeam
    ? blobUploadController(body)
    : undefined;
  /* #736 + wave-4: a POST/PUT/PATCH/DELETE must carry a Content-Length
     on the wire whenever the body length is known (empty bodies: IIS
     answers 411 without one; non-empty: direct Chrome sends the byte
     length, the engine wire did not). See contentLengthHeader. The
     merged list is then emitted in Chrome-like order, not the
     alphabetical Headers#forEach order. */
  const lenHeader = contentLengthHeader(method, headers, body, upload !== undefined);
  const wireHeaders = orderWireHeaders(lenHeader !== null ? [...headers, lenHeader] : headers);
  const pooled = (c as LibcurlClientLike & { session?: unknown }).session as
    | { close_now?: unknown; options?: Record<string, unknown>; constructor?: unknown }
    | undefined;
  /* Bundle-layout drift (no session, no close_now, no constructor):
     the pooled client request stays correct delivery-wise, so fall
     back rather than fail; the transport-gate workflow catches
     drift before any deploy. */
  if (
    POOLED_IDEMPOTENT.test(method) ||
    !pooled ||
    typeof pooled.close_now !== "function" ||
    typeof pooled.constructor !== "function"
  ) {
    /* #525: a cleartext pooled request needs the same HTTP/1.1 pin
       the fresh-session path applies (curlParams), while keeping the
       pooled session alive. Dispatch through the pooled session fetch
       when the bundle exposes it, mirroring the wrapper conversion
       (body, raw_headers, status, statusText). https remotes and
       bundle drift keep the wrapper request. */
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
    /* #556: the wrapper request has no upload seam; a Blob body here
       (only reachable when the seam exists but the pooled session is
       missing, a drift case the transport gate catches in CI) is
       materialized honestly. */
    if (body instanceof Blob) body = await body.arrayBuffer();
    return c.request(remote, method, body, wireHeaders, signal);
  }
  const Ctor = pooled.constructor as FreshSessionCtor;
  const session = new Ctor({ proxy: pooled.options?.proxy });
  let payload: Response & { raw_headers?: RawHeaders };
  try {
    const headersObj: Record<string, string> = {};
    for (const [key, value] of wireHeaders) headersObj[key] = value;
    /* #556: the fresh session must carry the streaming upload controller
       too: POST is non-idempotent, so Blob uploads always ride this
       path; dropping the controller would silently fall back to the
       fork bundle Request.arrayBuffer() materialization, the
       contiguous-wasm-buffer class the seam exists to avoid. */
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

/** #168: one fetch through the secondary client, same response shape
    as the primary libcurl path (rawHeaders survive for the cookie
    jar, null-body statuses normalized). No retry here: the caller
    owns the deadline and the single connect-class reset+retry. */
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
  return resp;
}

/* ---- Wisp socket lifecycle watcher (#74 follow-up) ------------------
   The wasm transports create the browser WebSocket to the wisp endpoint
   and never surface its lifecycle. We cannot change the wasm - but the
   socket comes from this scope's WebSocket constructor. installWispWatcher
   wraps it once at module evaluation (before any transport init), observes
   every socket whose URL matches the endpoint of the last init() config,
   and when the last live one closes it drops the singletons and
   proactively re-inits with capped exponential backoff, so the next
   request finds a live transport instead of failing. Purely
   observational: the transports keep owning their sockets' events.
   ponytail: the timer glue is live-verified, not unit-gated; the pure
   part (reconnectDelay) is unit-tested in transport-select.test.ts. */

/** Capped exponential reconnect backoff: 1s doubling, 60s ceiling.
    Negative attempts clamp to the first step. */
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
    /* A socket constructed since scheduling means someone re-initialized
       already - do not kill a live transport. */
    if (!lastCfg || liveWisp.size > 0) return;
    reset();
    init(lastCfg).catch(scheduleReconnect);
  }, delay);
}

/** Wrap the scope's WebSocket so wisp-endpoint sockets can be observed.
    Idempotent; a no-op where no WebSocket exists (tests, non-SW hosts). */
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

/* #496: credentialed wisp sockets carry the PasswordAuth extension
   in their client INFO; without credentials this is a pass-through. */
installWispAuthSocket();
/* ---- #639: vendor control-stream CLOSE crash guard -------------------
   The vendored wisp client (WispConnection in the libcurl bundle) only
   guards a packet for an unknown stream when its id is nonzero. A wisp
   CLOSE on the control stream (id 0) - which zeolite-server sends for
   every handshake rejection (wisp_core::handshake_reject: 0xc0
   AuthBadCredentials, 0xc1 AuthBadSignature, 0xc2 AuthRequired,
   InvalidInfo) - reaches close_stream(undefined) and throws "Cannot set
   properties of undefined (setting 'open')" out of the vendor's
   message listener. The throw aborts on_ws_msg before its
   connecting-to-open dispatch, so the initiating WispWebSocket never
   opens and the shared WispConnection stays wedged in the bundle's
   _wisp_connections cache under the same URL; every later proxied
   socket reuses the wedged connection and fails instantly until a
   reset() busts the cache key (live pin 160: each close_stream throw
   immediately preceded an ERR_FAILED burst). The bundle is never
   forked, so the reachable seam is the socket it constructs from this
   scope. This wrapper hides control-stream CLOSE frames from the
   vendor's message listener: the #496 auth wrapper is installed before
   it, so its listener runs first and still maps the auth outcomes and
   fails closed, and the server closes the websocket right after a
   handshake rejection, so the vendor's own close-event path
   (on_ws_close: live streams closed, shared connection evicted from
   the cache) runs cleanly instead of wedging. The vendor already
   ignores CLOSE for unknown nonzero streams itself (warn + return), so
   only the control stream needs hiding. Epoxy's wasm speaks full wisp
   v2 itself and needs its frames intact: the guard arms only for the
   libcurl engine. */

/** #639: pure wisp frame classifier - is this a CLOSE on the control
    stream? Layout [type u8][stream u32 LE][payload], CLOSE is type 4.
    Unit-gated in __tests__/transport-select.test.ts. */
export function isStreamZeroClose(b: Uint8Array): boolean {
  return b.length >= 5 && b[0] === 4 && b[1] === 0 && b[2] === 0 && b[3] === 0 && b[4] === 0;
}

const CLOSE_GUARD_FLAG = "__zlWispCloseGuard";

interface CloseGuardGlobal {
  WebSocket?: typeof WebSocket;
  location?: { href: string };
}

/* Binary message payloads (the vendor sets binaryType "arraybuffer");
   views and buffers both decode to bytes. */
function closeGuardBytes(d: unknown): Uint8Array | null {
  if (d instanceof ArrayBuffer) return new Uint8Array(d);
  if (ArrayBuffer.isView(d)) {
    const v = d as ArrayBufferView;
    return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  }
  return null;
}

/** Wrap the scope's WebSocket so wisp control-stream CLOSE frames
    never reach the vendor's message listener (#639). Idempotent; a
    no-op where no WebSocket exists. Must be installed AFTER
    installWispAuthSocket, so the auth wrapper's listener sees a frame
    before this guard hides it from the vendor. */
export function installWispCloseGuard(g: CloseGuardGlobal = globalThis as CloseGuardGlobal): void {
  const Orig = g.WebSocket;
  if (!Orig || (Orig as unknown as Record<string, unknown>)[CLOSE_GUARD_FLAG]) return;
  class ZlWispCloseGuardWebSocket extends Orig {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      try {
        /* epoxy's wasm speaks full wisp v2 and needs its own frames */
        if (engine !== "libcurl") return;
        const base = g.location?.href ?? "https://localhost/";
        const target = new URL(String(url), base);
        const sameEndpoint = (raw: string | null): boolean => {
          if (!raw) return false;
          const p = new URL(raw, base);
          return target.origin === p.origin && target.pathname === p.pathname;
        };
        if (!sameEndpoint(lastCfg?.websocket ?? null) && !sameEndpoint(altUrl)) return;
        /* The vendor registers its message listener after the socket is
           constructed, so this listener runs before it. */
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
    /* A UA-default change (setEpoxyUserAgent) drops the singletons
       after init; rebuild lazily from the last config so the next
       request carries the current wire default. An unconfigured
       transport keeps the honest "call init first" error. The fetch
       param is also named `init` and shadows the module init(), so
       the rebuild rides getEpoxy directly - the same arm init()
       takes for this engine. */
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
    /* A TLS-layer refusal of a derived voice falls back to the native
       hello for this worker and retries once (see the fallback lane
       comment at the voice setters); a pinned voice keeps its honest
       failure. A refused handshake precedes any application data, so
       the request was never delivered and the retry cannot resend it. */
    let res: Response & { rawHeaders?: unknown };
    try {
      res = await clientFetch();
    } catch (err) {
      if (epoxyIdentityVoice !== null || epoxyVoiceFallbackArmed || !epoxyTlsRefusalError(err)) throw err;
      /* #719: the unpinned default is already the native hello, so a
         refusal of it has nothing to fall back to; the lane stays armed
         only while a derived/shaped voice is effectively on the wire. */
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
    /* Rebuild so rawHeaders is the Zeolite pair shape (epoxy's own
       rawHeaders object maps name -> value | values; set-cookie pairs
       survive past the forbidden-header filter) and resp.headers
       carries the same pairs. Abort signals are not part of the epoxy
       surface; that limit is documented above, not faked. */
    const pairs = epoxyRawHeadersToPairs((res as Response & { rawHeaders?: unknown }).rawHeaders);
    const h = new Headers();
    for (const [k, v] of pairs) h.append(k, v);
    const resp = new Response(res.body as BodyInit | null, {
      status: res.status,
      statusText: res.statusText,
      headers: h,
    });
    (resp as Response & { rawHeaders?: RawHeaders }).rawHeaders = pairs;
    return resp;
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
  /* Null-body statuses (#92/#96): a 204/304 Response may not carry
     even an empty stream (TypeError), and the client hands back
     whatever the session built - normalize to the only legal
     shape. Semantically identical: these statuses have no body by
     definition. */
  const nullBody = res.status === 204 || res.status === 304;
  const resp = new Response(nullBody ? null : (res.body as BodyInit | null), {
    status: res.status,
    statusText: res.statusText,
    headers: h2,
  });
  /* Response construction drops set-cookie (fetch spec: forbidden
     response-header name), so the cookie jar can never read it off
     resp.headers. The transport's raw pairs survive here instead. */
  (resp as Response & { rawHeaders?: RawHeaders }).rawHeaders = res.headers;
  return resp;
}

/* WebSocket (1.3 Carbide). LibcurlClient.connect terminates TLS and
   runs the ws handshake over a raw wisp TCP stream, which is the same
   proven path proxied HTTPS uses. */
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
  /* Epoxy engine (#64): connect_websocket exists on the full build
     (verified: websocket.rs sits behind the "full" feature). The
     minimal build has no WS surface, so a deployment that vendored
     minimal fails honestly here - no silent fallback, no faked API. */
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
  /* No ping/lastPongAt seam (#61) and no drainAt write-acceptance seam
     (#546): connect() (dist 2.0.6, libcurl.js 0.7.5) exposes no WS
     control-frame surface and no accepted-bytes counter, so the wsbridge
     keepalive watchdog stays off and page bufferedAmount stays
     bridge-queue accounting against this transport. If a future
     transport build grows either seam, add the optional methods to the
     returned handle and the bridge arms itself. */
  return { send, close };
}