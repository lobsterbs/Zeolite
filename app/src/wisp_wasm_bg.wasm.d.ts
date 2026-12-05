/* tslint:disable */
/* eslint-disable */
export const memory: WebAssembly.Memory;
export const __wbg_get_jsframe_packetType: (a: number) => number;
export const __wbg_get_jsframe_streamId: (a: number) => number;
export const __wbg_jsframe_free: (a: number, b: number) => void;
export const __wbg_set_jsframe_packetType: (a: number, b: number) => void;
export const __wbg_set_jsframe_streamId: (a: number, b: number) => void;
export const closePacket: (a: number, b: number) => [number, number];
export const connectTcp: (a: number, b: number, c: number, d: number) => [number, number];
export const continuePacket: (a: number, b: number) => [number, number];
export const dataPacket: (a: number, b: number, c: number) => [number, number];
export const handshakeInfoPassword: (a: number, b: number, c: number, d: number) => [number, number];
export const handshake_info: () => [number, number];
export const jsframe_bufferRemaining: (a: number) => number;
export const jsframe_closeReason: (a: number) => number;
export const jsframe_isClose: (a: number) => number;
export const jsframe_isContinue: (a: number) => number;
export const jsframe_isData: (a: number) => number;
export const jsframe_payload: (a: number) => [number, number];
export const parseFrame: (a: number, b: number) => number;
export const __wbindgen_externrefs: WebAssembly.Table;
export const __wbindgen_free: (a: number, b: number, c: number) => void;
export const __wbindgen_malloc: (a: number, b: number) => number;
export const __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
export const __wbindgen_start: () => void;
