
export function wsPayload(data: unknown): { data: string | Blob | ArrayBuffer | ArrayBufferView; bytes: number } {
  if (data instanceof Blob) return { data, bytes: data.size };
  if (ArrayBuffer.isView(data) && typeof SharedArrayBuffer !== "undefined" && data.buffer instanceof SharedArrayBuffer)
    throw new TypeError();
  if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) return { data, bytes: data.byteLength };
  
  if (typeof data === "symbol") throw new TypeError("Symbol");
  const text = String(data);
  return { data: text, bytes: new TextEncoder().encode(text).byteLength };
}
