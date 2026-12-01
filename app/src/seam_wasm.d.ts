/* tslint:disable */
/* eslint-disable */

/**
 * rules.kdl body to RulesData JSON; None when the KDL parse
 * fails, which the loader maps to its existing "invalid" doctor
 * state, exactly like the TS parseKdl throw.
 */
export function parseRulesKdl(body: string): string | undefined;

/**
 * siteconfig.kdl body to SiteRules JSON; None on parse failure.
 */
export function parseSiteconfigKdl(body: string): string | undefined;

/**
 * CSP engine planner (csp-enforce.ts planEngineCsp): returns the
 * CspEnginePlan JSON. The registry, gate and fetch wiring stay
 * TS-side (#615 scope).
 */
export function planEngineCsp(raw: string, doc_url: string): string;

/**
 * CSP translation planner (csp-translation.ts planCspTranslation):
 * returns the CspTranslationPlan JSON.
 */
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
