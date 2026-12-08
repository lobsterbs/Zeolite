/* tslint:disable */
/* eslint-disable */


export class JsCssRewriter {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * End of stream: flush retained bytes.
     */
    finish(): string;
    constructor(origin: string, base: string, prefix: string, scheme: string, key?: string | null);
    
    process(chunk: string): string;
}

export class JsRewriter {
    free(): void;
    [Symbol.dispose](): void;
    
    add_injection(path: string): void;
    /**
     * End of stream: flush retained bytes.
     */
    finish(): string;
    
    constructor(origin: string, base: string, prefix: string, scheme: string, key?: string | null);
    
    process(chunk: string): string;
    rewrite_script(source: string): string;
    
    set_blocked_hosts(hosts: string[]): void;
    
    set_lazy_images(): void;
    set_location_policy(mode: string, max_bytes: number): void;
    
    set_origin_pinning_skip(on: boolean): void;
    
    set_trace(on: boolean): void;
    
    take_base(): string | undefined;
    take_location_events(): string;
    
    take_trace(): string;
}


export function globalsStats(): string;


export function hasOriginPinningRegex(js: string): boolean;


export function rewriteCss(css: string, origin: string, base: string, prefix: string, scheme: string, key?: string | null): string;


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


export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;


export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
