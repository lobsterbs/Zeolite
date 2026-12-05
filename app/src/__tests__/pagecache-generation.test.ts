import { afterEach, describe, expect, it } from "vitest";
import { syncCacheGeneration } from "../request";
import { ZEOLITE_BASE_VERSION } from "../swstate";

/* Cache generation: stored entries are post-rewrite bytes, so an
   engine upgrade must wipe buckets whose entries predate the
   current base version. The marker lives in its own cache; a
   mismatch (or a first run) wipes all four bucket caches and
   rewrites the marker. */

type Store = Map<string, Response>;
const gen = new Map() as Store;
const deleted: string[] = [];

function vm(m: Store) {
  /* the real Cache API accepts a plain string key (it becomes the request URL); mirror that */
  const keyOf = (req: Request | string) => (typeof req === 'string' ? req : req.url);
  return {
    match: async (req: Request | string) => m.get(keyOf(req))?.clone() ?? null,
    put: async (req: Request | string, response: Response) => {
      const kept = response.clone();
      await response.arrayBuffer();
      m.set(keyOf(req), kept);
    },
    delete: async (req: Request | string) => m.delete(keyOf(req)),
    keys: async () => [...m.keys()].map((url) => new Request(url)),
  };
}

function setup(marker?: string): void {
  gen.clear();
  deleted.length = 0;
  if (marker !== undefined) gen.set("zl-generation", new Response(marker));
  (globalThis as { caches?: unknown }).caches = {
    open: async (name: string) => vm(name === "zeolite-cache-gen-v1" ? gen : new Map() as Store),
    delete: async (name: string) => {
      deleted.push(name);
      return true;
    },
  };
}

afterEach(() => {
  delete (globalThis as { caches?: unknown }).caches;
});

describe("cache generation sync", () => {
  it("wipes every bucket on a first run and writes the marker", async () => {
    setup();
    await syncCacheGeneration();
    expect(deleted.slice().sort()).toEqual([
      "zeolite-assets-index-v1",
      "zeolite-assets-v1",
      "zeolite-pages-index-v1",
      "zeolite-pages-v2",
    ]);
    expect(await (gen.get("zl-generation") as Response).text()).toBe(ZEOLITE_BASE_VERSION);
  });

  it("keeps buckets when the marker matches the current base version", async () => {
    setup(ZEOLITE_BASE_VERSION);
    await syncCacheGeneration();
    expect(deleted).toEqual([]);
  });

  it("wipes buckets when the marker names an older engine", async () => {
    setup("3.4.31 Sodalite");
    await syncCacheGeneration();
    expect(deleted.length).toBe(4);
    expect(await (gen.get("zl-generation") as Response).text()).toBe(ZEOLITE_BASE_VERSION);
  });
});