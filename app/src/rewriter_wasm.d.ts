/* tslint:disable */
/* eslint-disable */

/**
 * Streaming CSS rewriter for standalone stylesheet bodies (2.4
 * Bromide): the SW feeds response chunks in, gets rewritten chunks
 * out. No whole-body buffering, so large CSS does not delay first
 * paint, and no document init is injected (CSS is not a document).
 */
export class JsCssRewriter {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * End of stream: flush retained bytes.
     */
    finish(): string;
    constructor(origin: string, base: string, prefix: string, scheme: string, key?: string | null);
    /**
     * Feed one body chunk, get back everything that can be emitted now.
     */
    process(chunk: string): string;
}

export class JsRewriter {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Phase 3 injection hooks: add a script path injected into <head>
     * of this page (per-site, userscript-style).
     */
    add_injection(path: string): void;
    /**
     * End of stream: flush retained bytes.
     */
    finish(): string;
    /**
     * origin: engine origin, e.g. "https://jet.example.com"
     * base: the real destination URL of the page being rewritten
     * prefix: codec path prefix (default "/j/")
     * scheme: route scheme ("mirror" or the b64u default)
     * key: base64url 16-byte opaque route key (#55); None = legacy
     */
    constructor(origin: string, base: string, prefix: string, scheme: string, key?: string | null);
    /**
     * Feed one body chunk, get back everything that can be emitted now.
     */
    process(chunk: string): string;
    rewrite_script(source: string): string;
    /**
     * Phase 3 ad/tracker blocking: hosts whose subresource tags are
     * dropped at rewrite time.
     */
    set_blocked_hosts(hosts: string[]): void;
    /**
     * Opt-in lazy images (host toggle): inject loading=\"lazy\" on
     * <img> tags that lack one. See RewriteConfig::lazy_images.
     */
    set_lazy_images(): void;
    set_location_policy(mode: string, max_bytes: number): void;
    /**
     * #618: opt out of the #449 origin-pinning literal skip (the
     * owner page host decided; see app/src/transform.ts).
     */
    set_origin_pinning_skip(on: boolean): void;
    /**
     * #529: opt-in token-level decision tracing for this instance
     * (see trace.rs). Off by default: nothing is recorded and
     * nothing allocated.
     */
    set_trace(on: boolean): void;
    /**
     * #532: the folded absolute upstream base once the first
     * <base href> was seen (None when no base element appeared).
     * The serve seam drains it per chunk and posts the hostless
     * form to the page so the virtual location view can serve
     * document.baseURI reads.
     */
    take_base(): string | undefined;
    take_location_events(): string;
    /**
     * #529: drain this instance's aggregated (pass, decision)
     * counters as a deterministic JSON array and reset them. Fixed
     * vocabulary only - no source text or URL ever appears.
     */
    take_trace(): string;
}

/**
 * #235 diagnostics: cumulative JS globals-pass counters
 * ("parsed,failed,renamed") for the SW's diag seam.
 */
export function globalsStats(): string;

/**
 * #449: does this script body pin its generated URLs with an
 * anchored ^https?: regex? Pinned bodies keep their URL literals
 * verbatim in rewriteJsBody (the loader validates them); the SW
 * records the machine-readable literal-skip reason when this fires.
 */
export function hasOriginPinningRegex(js: string): boolean;

/**
 * One-shot CSS pass for complete strings (style blocks). Standalone
 * stylesheets use the streaming JsCssRewriter below instead.
 */
export function rewriteCss(css: string, origin: string, base: string, prefix: string, scheme: string, key?: string | null): string;

/**
 * #46: one-shot external script body pass for the SW's
 * script-destination seam: URL-literal rewriting + frame-buster
 * neutralization, the same pipeline inline <script> bodies get.
 * Same encoder semantics (engine routes unwrap to the innermost
 * destination, opaque schemes pass through, fragments re-attach);
 * base is the script's own URL.
 */
export function rewriteJsBody(js: string, origin: string, base: string, prefix: string, scheme: string, key?: string | null): string;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_jscssrewriter_free: (a: number, b: number) => void;
    readonly __wbg_jsrewriter_free: (a: number, b: number) => void;
    readonly globalsStats: () => [number, number];
    readonly hasOriginPinningRegex: (a: number, b: number) => number;
    readonly jscssrewriter_finish: (a: number) => [number, number];
    readonly jscssrewriter_new: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => number;
    readonly jscssrewriter_process: (a: number, b: number, c: number) => [number, number];
    readonly jsrewriter_add_injection: (a: number, b: number, c: number) => void;
    readonly jsrewriter_finish: (a: number) => [number, number];
    readonly jsrewriter_new: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => number;
    readonly jsrewriter_process: (a: number, b: number, c: number) => [number, number];
    readonly jsrewriter_rewrite_script: (a: number, b: number, c: number) => [number, number];
    readonly jsrewriter_set_blocked_hosts: (a: number, b: number, c: number) => void;
    readonly jsrewriter_set_lazy_images: (a: number) => void;
    readonly jsrewriter_set_location_policy: (a: number, b: number, c: number, d: number) => void;
    readonly jsrewriter_set_origin_pinning_skip: (a: number, b: number) => void;
    readonly jsrewriter_set_trace: (a: number, b: number) => void;
    readonly jsrewriter_take_base: (a: number) => [number, number];
    readonly jsrewriter_take_location_events: (a: number) => [number, number];
    readonly jsrewriter_take_trace: (a: number) => [number, number];
    readonly rewriteCss: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number) => [number, number];
    readonly rewriteJsBody: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number) => [number, number];
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __externref_table_alloc: () => number;
    readonly __externref_drop_slice: (a: number, b: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
