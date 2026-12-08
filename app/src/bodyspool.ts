/// <reference lib="webworker" />


export const REPLAY_SPOOL_CAP = 256 * 1024 * 1024;
export const TOTAL_SPOOL_BUDGET = 512 * 1024 * 1024;
const SPOOL_DIR = "zl-replay-spool";
const SPOOL_SWEEP_AGE_MS = 10 * 60 * 1000;
const SPOOL_SWEEP_MAX = 64;


export interface SpoolRoot {
  getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<SpoolDir>;
}
export interface SpoolDir {
  getFileHandle(name: string, opts?: { create?: boolean }): Promise<SpoolFileHandle>;
  removeEntry(name: string): Promise<void>;
  entries(): AsyncIterable<[string, SpoolFileHandle]>;
}
export interface SpoolFileHandle {
  createWritable(): Promise<SpoolWritable>;
  getFile(): Promise<File>;
}
export interface SpoolWritable {
  write(chunk: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort?(): Promise<void>;
}

let rootOverride: SpoolRoot | null = null;
export function setSpoolRootForTests(root: SpoolRoot | null): void {
  rootOverride = root;
}

async function spoolRoot(): Promise<SpoolRoot | null> {
  if (rootOverride) return rootOverride;
  try {
    const st = (globalThis as unknown as { navigator?: { storage?: { getDirectory?: () => Promise<SpoolRoot> } } }).navigator?.storage;
    if (typeof st?.getDirectory === "function") return await st.getDirectory();
  } catch {
    /* storage unavailable: the caller keeps the one-shot behavior */
  }
  return null;
}

export class SpoolUnavailableError extends Error {}
export class SpoolCapError extends Error {}

let liveSpooledBytes = 0;

let inFlightSpooledBytes = 0;
let spoolSeq = 0;


async function sweepOrphans(dir: SpoolDir): Promise<void> {
  const now = Date.now();
  const victims: string[] = [];
  try {
    for await (const [name, handle] of dir.entries()) {
      const f = await handle.getFile().catch(() => null);
      if (f && now - f.lastModified > SPOOL_SWEEP_AGE_MS) victims.push(name);
      if (victims.length >= SPOOL_SWEEP_MAX) break;
    }
    for (const v of victims) await dir.removeEntry(v).catch(() => undefined);
  } catch {
    /* best effort only */
  }
}

export interface SpoolHandle {
  
  file: File;
  bytes: number;
  
  release(): Promise<void>;
}


interface SpoolSink {
  dir: SpoolDir;
  fh: SpoolFileHandle;
  writable: SpoolWritable;
  name: string;
}

async function spoolSink(): Promise<SpoolSink> {
  const root = await spoolRoot();
  if (!root) throw new SpoolUnavailableError("no OPFS storage root for the replay spool");
  try {
    const dir = await root.getDirectoryHandle(SPOOL_DIR, { create: true });
    await sweepOrphans(dir);
    const name = "zl-" + Date.now() + "-" + (spoolSeq++) + ".body";
    const fh = await dir.getFileHandle(name, { create: true });
    const writable = await fh.createWritable();
    return { dir, fh, writable, name };
  } catch (err) {
    
    throw new SpoolUnavailableError("replay spool unavailable: " + String(err));
  }
}


export async function spoolBody(
  stream: ReadableStream<Uint8Array>,
  opts: { cap?: number; totalBudget?: number } = {},
): Promise<SpoolHandle> {
  
  const sink = await spoolSink();
  return spoolToSink(sink, stream.getReader(), opts);
}


export async function spoolFromReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  opts: { cap?: number; totalBudget?: number; prefix?: Uint8Array[] } = {},
): Promise<SpoolHandle> {
  return spoolToSink(await spoolSink(), reader, opts);
}

async function spoolToSink(
  sink: SpoolSink,
  reader: ReadableStreamDefaultReader<Uint8Array>,
  opts: { cap?: number; totalBudget?: number; prefix?: Uint8Array[] },
): Promise<SpoolHandle> {
  const cap = opts.cap ?? REPLAY_SPOOL_CAP;
  const budget = opts.totalBudget ?? TOTAL_SPOOL_BUDGET;
  const { dir, fh, writable, name } = sink;
  let total = 0;
  
  let reserved = 0;
  const cleanup = async (): Promise<void> => {
    inFlightSpooledBytes -= reserved;
    reserved = 0;
    try {
      await writable.abort?.();
    } catch {
      /* already closed or gone */
    }
    try {
      await reader.cancel();
    } catch {
      /* already consumed or errored */
    }
    await dir.removeEntry(name).catch(() => undefined);
  };
  
  const ingest = async (value: Uint8Array): Promise<void> => {
    total += value.byteLength;
    if (total > cap) throw new SpoolCapError("replay spool cap exceeded at " + total + " of " + cap + " bytes");
    reserved += value.byteLength;
    inFlightSpooledBytes += value.byteLength;
    if (liveSpooledBytes + inFlightSpooledBytes > budget) throw new SpoolCapError("replay spool live budget exceeded at " + total + " bytes");
    await writable.write(value);
  };
  try {
    for (const chunk of opts.prefix ?? []) await ingest(chunk);
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      await ingest(value);
    }
    await writable.close();
  } catch (err) {
    await cleanup();
    throw err;
  }
  let file: File;
  try {
    file = await fh.getFile();
  } catch (err) {
    await cleanup();
    throw err;
  }
  inFlightSpooledBytes -= total;
  reserved = 0;
  liveSpooledBytes += total;
  let released = false;
  return {
    file,
    bytes: total,
    async release(): Promise<void> {
      if (released) return;
      released = true;
      liveSpooledBytes -= total;
      await dir.removeEntry(name).catch(() => undefined);
    },
  };
}
