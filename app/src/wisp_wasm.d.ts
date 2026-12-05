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

/**
 * CLOSE a stream (or stream 0 to end the whole connection).
 */
export function closePacket(stream_id: number, reason: number): Uint8Array;

/**
 * CONNECT for a new TCP stream to host:port.
 */
export function connectTcp(stream_id: number, port: number, hostname: string): Uint8Array | undefined;

/**
 * CONTINUE: tell the peer it may keep sending (buffer window).
 */
export function continuePacket(stream_id: number, buffer_remaining: number): Uint8Array;

/**
 * DATA payload on a stream.
 */
export function dataPacket(stream_id: number, payload: Uint8Array | number[]): Uint8Array;

/**
 * A Wisp v2 password-auth client INFO frame, using the canonical
 * wisp-core encoder. The browser's vendored libcurl/epoxy transport
 * does NOT invoke this helper today: do not claim authenticated
 * browsing until the vendor connection owns this negotiated frame.
 * Invalid credentials fail closed (None), never become URL parameters.
 */
export function handshakeInfoPassword(username: string, password: string): Uint8Array | undefined;

/**
 * Client INFO for the v2 handshake (stream 0).
 */
export function handshake_info(): Uint8Array;

/**
 * Parse one WebSocket message into a frame. Returns undefined if the
 * message is not a valid frame (caller should drop the connection).
 */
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
