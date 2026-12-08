/* tslint:disable */
/* eslint-disable */


export function clearAll(): void;


export function clearBucket(ns: string, bucket: string): number;


export function clearNs(ns: string): string;


export function clearScoped(ns: string, host: string): string;


export function exportAll(): string;


export function exportNs(ns: string): string;


export function matchDocument(ns: string, page_url: string, now: number): string;


export function matchRequest(ns: string, request_url: string, now: number): string;


export function mergeNs(ns: string, entries_json: string, rule: string): string;


export function removeIdentities(ns: string, ids_json: string): number;


export function replaceNs(ns: string, entries_json: string): number;


export function setPsl(f: Function): void;


export function storeBatch(ns: string, bucket: string, origin_url: string, headers_json: string, from_script: boolean, now: number): string;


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


export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;


export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
