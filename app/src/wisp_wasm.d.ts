/* tslint:disable */
/* eslint-disable */

export class JsFrame {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    packetType: number;
    streamId: number;
    readonly bufferRemaining: number;
    readonly closeReason: number;
    readonly isClose: boolean;
    readonly isContinue: boolean;
    readonly isData: boolean;
    readonly payload: Uint8Array;
}


export function closePacket(stream_id: number, reason: number): Uint8Array;


export function connectTcp(stream_id: number, port: number, hostname: string): Uint8Array | undefined;


export function continuePacket(stream_id: number, buffer_remaining: number): Uint8Array;

/**
 * DATA payload on a stream.
 */
export function dataPacket(stream_id: number, payload: Uint8Array | number[]): Uint8Array;


export function handshakeInfoPassword(username: string, password: string): Uint8Array | undefined;


export function handshake_info(): Uint8Array;


export function parseFrame(msg: Uint8Array | number[]): JsFrame | undefined;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_get_jsframe_packetType: (a: number) => number;
    readonly __wbg_get_jsframe_streamId: (a: number) => number;
    readonly __wbg_jsframe_free: (a: number, b: number) => void;
    readonly __wbg_set_jsframe_packetType: (a: number, b: number) => void;
    readonly __wbg_set_jsframe_streamId: (a: number, b: number) => void;
    readonly closePacket: (a: number, b: number) => [number, number];
    readonly connectTcp: (a: number, b: number, c: number, d: number) => [number, number];
    readonly continuePacket: (a: number, b: number) => [number, number];
    readonly dataPacket: (a: number, b: number, c: number) => [number, number];
    readonly handshakeInfoPassword: (a: number, b: number, c: number, d: number) => [number, number];
    readonly handshake_info: () => [number, number];
    readonly jsframe_bufferRemaining: (a: number) => number;
    readonly jsframe_closeReason: (a: number) => number;
    readonly jsframe_isClose: (a: number) => number;
    readonly jsframe_isContinue: (a: number) => number;
    readonly jsframe_isData: (a: number) => number;
    readonly jsframe_payload: (a: number) => [number, number];
    readonly parseFrame: (a: number, b: number) => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;


export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;


export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
