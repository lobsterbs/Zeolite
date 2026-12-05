/* tslint:disable */
/* eslint-disable */

/**
 * Teardown: cookies do not survive an engine switch. The PSL
 * predicate stays: it is an init-time injection, not jar state.
 */
export function clearAll(): void;

/**
 * Clear one origin bucket; returns how many cookies died.
 */
export function clearBucket(ns: string, bucket: string): number;

/**
 * Clear one namespace; returns { jars, cookies } counts.
 */
export function clearNs(ns: string): string;

/**
 * Clear every cookie whose scope applies to the host, across the
 * namespace's buckets (#337/#49); { jars, cookies } JSON.
 */
export function clearScoped(ns: string, host: string): string;

/**
 * Every namespace: { ns: [[bucketId, [cookie, ...]], ...] }.
 */
export function exportAll(): string;

/**
 * One namespace exported as [[bucketId, [cookie, ...]], ...].
 */
export function exportNs(ns: string): string;

/**
 * The document.cookie oracle: matched cookies in 5.4 order, no
 * HttpOnly, no expired.
 */
export function matchDocument(ns: string, page_url: string, now: number): string;

/**
 * RFC 6265 5.4 request matching: the matched cookies in 5.4
 * order plus the lazily purged expired ones (the TS seam
 * reschedules persistence when purged is non-empty).
 */
export function matchRequest(ns: string, request_url: string, now: number): string;

/**
 * Session-import merge (jarMerge): bucket-local conflicts resolve
 * by the rule ("import-wins" default, "keep-newest" the other).
 * Returns { jars, cookies, conflicts } like the TS seam.
 */
export function mergeNs(ns: string, entries_json: string, rule: string): string;

/**
 * Retire identities wherever they live in the namespace; every
 * matching cookie dies. Returns how many were removed.
 */
export function removeIdentities(ns: string, ids_json: string): number;

/**
 * Replace a whole namespace from the export shape. Malformed
 * records are dropped, never admitted; empty buckets drop, like
 * the TS seams that never store empty jars. Returns how many
 * cookies the namespace now holds.
 */
export function replaceNs(ns: string, entries_json: string): number;

/**
 * The tldts predicate, injected once at init before any store.
 */
export function setPsl(f: Function): void;

/**
 * Admit a batch of raw Set-Cookie headers for one response
 * origin into one bucket. Returns the outcome array in header
 * order. Malformed arguments fail safe: no admissions, [].
 */
export function storeBatch(ns: string, bucket: string, origin_url: string, headers_json: string, from_script: boolean, now: number): string;

/**
 * The 6.1 capacity sweep without protection (the persist seam's
 * contract). Returns the removed cookies.
 */
export function sweep(ns: string, now: number): string;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly clearAll: () => void;
    readonly clearBucket: (a: number, b: number, c: number, d: number) => number;
    readonly clearNs: (a: number, b: number) => [number, number];
    readonly clearScoped: (a: number, b: number, c: number, d: number) => [number, number];
    readonly exportAll: () => [number, number];
    readonly exportNs: (a: number, b: number) => [number, number];
    readonly matchDocument: (a: number, b: number, c: number, d: number, e: number) => [number, number];
    readonly matchRequest: (a: number, b: number, c: number, d: number, e: number) => [number, number];
    readonly mergeNs: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number];
    readonly removeIdentities: (a: number, b: number, c: number, d: number) => number;
    readonly replaceNs: (a: number, b: number, c: number, d: number) => number;
    readonly setPsl: (a: any) => void;
    readonly storeBatch: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => [number, number];
    readonly sweep: (a: number, b: number, c: number) => [number, number];
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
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
