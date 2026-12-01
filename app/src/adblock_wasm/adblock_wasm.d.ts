/* tslint:disable */
/* eslint-disable */

/**
 * The wasm binding used by the Zeolite service worker. Loads lazily
 * when filter lists load, never at service worker boot (#562).
 */
export class WasmAdblock {
    free(): void;
    [Symbol.dispose](): void;
    canary_blocks(): boolean;
    check_network(url: string, source_url: string, request_type: string, method: string): string | undefined;
    cosmetic(url: string): string;
    hidden_css(url: string, classes_json: string, ids_json: string): string;
    input_rules(): number;
    constructor(lists_json: string);
}

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_wasmadblock_free: (a: number, b: number) => void;
    readonly wasmadblock_canary_blocks: (a: number) => number;
    readonly wasmadblock_check_network: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => [number, number];
    readonly wasmadblock_cosmetic: (a: number, b: number, c: number) => [number, number];
    readonly wasmadblock_hidden_css: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number];
    readonly wasmadblock_input_rules: (a: number) => number;
    readonly wasmadblock_new: (a: number, b: number) => [number, number, number];
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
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
