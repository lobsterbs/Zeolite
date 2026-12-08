import "fake-indexeddb/auto";
import { afterEach, describe, expect, it } from "vitest";
import { pageCacheMatch, pageCacheStore } from "../request";

/* #820 gate pins: per-client byte budget, no internal headers on the
   served view, repeat-visit byte identity. Harness mirrors
   pagecache-budget.test.ts (Map-backed Cache shims). */

const pages = new Map<string, Response>();
const metadata = new Map<string, Response>();

const pageCache = {
  match: async (req: Request) => pages.get(req.url)?.clone() ?? null,
  put: async (req: Request, response: Response) => {
    const retained = response.clone();
    await response.arrayBuffer();
    pages.set(req.url, retained);
  },
  delete: async (req: Request) => pages.delete(req.url),
  keys: async () => [...pages.keys()].map((url) => new Request(url)),
};

const indexCache = {
  match: async (req: Request) => metadata.get(req.url)?.clone() ?? null,
  put: async (req: Request, response: Response) => {
    const retained = response.clone();
    await response.text();
    metadata.set(req.url, retained);
  },
  delete: async (req: Request) => metadata.delete(req.url),
  keys: async () => [...metadata.keys()].map((url) => new Request(url)),
};

afterEach(() => {
  pages.clear();
  metadata.clear();
  delete (globalThis as { caches?: unknown }).caches;
  delete (globalThis as { self?: unknown }).self;
});

function setup(): void {
  (globalThis as { self?: unknown }).self = { location: { origin: "https://zl.test" } };
  (globalThis as { caches?: unknown }).caches = {
    keys: async () => ["zeolite-pages-v2", "zeolite-pages-index-v1", "zeolite-assets-v1", "zeolite-assets-index-v1"],
    open: async (name: string) => name.endsWith("-index-v1") ? indexCache : pageCache,
  };
}

const headers = { "cache-control": "max-age=600", "content-type": "text/plain" };
const MB = 1024 * 1024;
const big = () => new Response("x".repeat(4 * MB), { headers });

describe("#820 warm page cache", () => {
  it("evicts only the storing client's LRU rows at its per-client byte share", async () => {
    setup();
    /* asset bucket: 256 MiB total, so the per-client share is 64 MiB;
       4 MiB entries -> 16 fit, the 17th evicts the client's oldest. */
    for (let i = 0; i < 4; i++) {
      const url = `https://cdn.example/b-${i}`;
      expect(await pageCacheStore(new Request(url), big(), false, undefined, "clientB")).not.toBeNull();
    }
    for (let i = 0; i < 17; i++) {
      const url = `https://cdn.example/a-${i}`;
      expect(await pageCacheStore(new Request(url), big(), false, undefined, "clientA")).not.toBeNull();
    }
    expect(pages.has("https://cdn.example/a-0")).toBe(false); /* clientA's own LRU evicted */
    expect(pages.has("https://cdn.example/a-16")).toBe(true);
    for (let i = 0; i < 4; i++) expect(pages.has(`https://cdn.example/b-${i}`)).toBe(true); /* clientB untouched */
    const row = JSON.parse(await metadata.get("https://cdn.example/a-16")!.clone().text());
    expect(row).toMatchObject({ client: "clientA" });
    expect(row.bytes).toBe(4 * MB);
  });

  it("serves the keepView copy without internal x-zl-* headers while the stored entry keeps them", async () => {
    setup();
    const req = new Request("https://cdn.example/app.js");
    const view = await pageCacheStore(req, new Response("body", { headers }), true, undefined, "clientA");
    expect(view).not.toBeNull();
    for (const h of ["x-zl-cached-at", "x-zl-page-bytes", "x-zl-final-url", "x-zl-vary", "x-zl-vary-values"]) {
      expect(view!.headers.get(h)).toBeNull();
    }
    expect(view!.headers.get("cache-control")).toBe("max-age=600");
    const stored = pages.get(req.url)!;
    expect(stored.headers.get("x-zl-cached-at")).not.toBeNull();
    expect(stored.headers.get("x-zl-page-bytes")).not.toBeNull();
  });

  it("serves a repeat visit from cache with byte-identical rewritten bytes", async () => {
    setup();
    const req = new Request("https://cdn.example/chunk.js");
    const rewritten = "rewritten(" + "y".repeat(1000) + ")";
    expect(await pageCacheStore(req, new Response(rewritten, { headers }), false, undefined, "clientA")).not.toBeNull();
    const hit = await pageCacheMatch(req, () => {}, { clientId: "clientA" });
    expect(hit).not.toBeNull();
    expect(await hit!.clone().text()).toBe(rewritten);
  });
});
