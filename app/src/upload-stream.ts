

export const UPLOAD_CHUNK_BYTES = 65536;
export const UPLOAD_QUEUE_CHUNKS = 2;

export interface UploadController {
  chunkSize: number;
  
  contentLength: number;
  
  resume: (() => void) | null;
  
  read(view: Uint8Array, max: number): number;
}

export function blobUploadController(blob: Blob, chunkSize = UPLOAD_CHUNK_BYTES): UploadController {
  let offset = 0;
  let eof = false;
  let failed = false;
  let pumping = false;
  let paused = false;
  const queue: Uint8Array[] = [];
  const ctrl: UploadController = {
    chunkSize,
    contentLength: blob.size,
    resume: null,
    read(view: Uint8Array, max: number): number {
      if (failed) return -2;
      if (queue.length === 0) {
        if (eof) return 0;
        
        paused = true;
        void fill();
        return -1;
      }
      const head = queue[0];
      const n = Math.min(head.length, view.length, max);
      view.set(head.subarray(0, n));
      if (n < head.length) queue[0] = head.subarray(n);
      else queue.shift();
      void fill();
      return n;
    },
  };
  const drain = (): void => {
    if (!paused) return;
    paused = false;
    try {
      ctrl.resume?.();
    } catch {
      
    }
  };
  const fill = async (): Promise<void> => {
    if (pumping || eof || failed) return;
    pumping = true;
    try {
      while (queue.length < UPLOAD_QUEUE_CHUNKS && !eof && !failed) {
        if (offset >= blob.size) {
          eof = true;
          break;
        }
        const buf = await blob.slice(offset, offset + chunkSize).arrayBuffer();
        offset += buf.byteLength;
        if (buf.byteLength === 0) {
          eof = true;
          break;
        }
        queue.push(new Uint8Array(buf));
      }
    } catch {
      failed = true;
    }
    pumping = false;
    drain();
  };
  void fill();
  return ctrl;
}
