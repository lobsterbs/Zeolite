/* tslint:disable */
/* eslint-disable */


export function parseRulesKdl(body: string): string | undefined;


export function parseSiteconfigKdl(body: string): string | undefined;


export function planEngineCsp(raw: string, doc_url: string): string;


export function planTranslation(raw: string, report_only: boolean): string;

/**
 * diag.ts redactSecrets: the single secret-redaction boundary.
 */
export function redactSecrets(s: string): string;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly parseRulesKdl: (a: number, b: number) => [number, number];
    readonly parseSiteconfigKdl: (a: number, b: number) => [number, number];
    readonly planEngineCsp: (a: number, b: number, c: number, d: number) => [number, number];
    readonly planTranslation: (a: number, b: number, c: number) => [number, number];
    readonly redactSecrets: (a: number, b: number) => [number, number];
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;


export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;


export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
