import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";



const { gate, transport } = vi.hoisted(() => {
  let release: () => void = () => {};
  const promise = new Promise<void>((r) => (release = r));
  const handler = async (_headers?: Headers, _dest?: string): Promise<Response> => {
    await promise;
    return new Response("fresh");
  };
  return { gate: { promise, release }, transport: { handler } };
});

vi.mock("../transport", () => ({
  currentEngine: () => "libcurl",
  wispTransport: {
    ready: async () => {},
    fetch: async (dest: string, init?: { method?: string; headers?: Headers }) =>
      transport.handler(init?.headers, dest),
  },
}));

import {
  cacheRewriteBase,
  cacheStorable,
  cacheTtl,
  ifRangeAccepts,
  pageCacheClear,
  pageCacheMatch,
  pageCacheStore,
  rangeFromEntry,
} from "../request";

describe("cacheTtl / cacheStorable", () => {
  it("gives no-cache and no-store a zero TTL", () => {
    expect(cacheTtl(new Headers({ "cache-control": "no-store" }))).toBe(0);
    expect(cacheTtl(new Headers({ "cache-control": "no-cache" }))).toBe(0);
    expect(cacheTtl(new Headers({ "cache-control": "max-age=60, no-cache" }))).toBe(0);
  });

  it("stores no-cache but never no-store (#115)", () => {
    expect(cacheStorable(new Headers({ "cache-control": "no-cache" }))).toBe(true);
    expect(cacheStorable(new Headers({ "cache-control": "no-store" }))).toBe(false);
    expect(cacheStorable(new Headers())).toBe(true);
  });

  it("honors max-age, capped at one day", () => {
    expect(cacheTtl(new Headers({ "cache-control": "max-age=60" }))).toBe(60_000);
    expect(cacheTtl(new Headers({ "cache-control": "max-age=999999" }))).toBe(24 * 60 * 60 * 1000);
  });

  it("caps freshness at a caller-supplied asset cap (#730 lane)", () => {
    const week = 7 * 24 * 60 * 60 * 1000;
    expect(cacheTtl(new Headers({ "cache-control": "max-age=999999" }), week)).toBe(week);
    expect(cacheTtl(new Headers({ "cache-control": "max-age=60" }), week)).toBe(60_000);
  });

  it("falls back to the default TTL without cache-control", () => {
    expect(cacheTtl(new Headers())).toBeGreaterThan(0);
  });
});

describe("pageCacheMatch stale serving", () => {
  afterEach(() => {
    delete (globalThis as { caches?: unknown }).caches;
    delete (globalThis as { self?: unknown }).self;
    transport.handler = async () => {
      await gate.promise;
      return new Response("fresh");
    };
  });

  it("serves the stale hit before the refresh settles and registers the refresh with keepAlive", async () => {
    const stored = new Response("stale", {
      headers: {
        "content-type": "text/plain",
        "cache-control": "max-age=60",
        "x-zl-cached-at": String(Date.now() - 60 * 60 * 1000),
      },
    });
    const puts: unknown[] = [];
    const fake = {
      match: async () => stored,
      delete: async () => true,
      put: async (_req: Request, resp: Response) => void puts.push(resp),
      keys: async () => [] as Request[],
    };
    (globalThis as { caches?: unknown }).caches = { open: async () => fake };
    
    (globalThis as { self?: unknown }).self = {
      location: { origin: "https://zl.test" },
    };

    const kept: Promise<unknown>[] = [];
    const hit = await pageCacheMatch(new Request("https://e.example/p"), (p) => void kept.push(p));
    if (!hit) throw new Error("expected the stale copy to be served");
    
    expect(await hit.clone().text()).toBe("stale");
    expect(kept.length).toBe(1);

    gate.release();
    await kept[0];
    expect(puts.length).toBe(1);
  });

  it("sends If-None-Match on the stale refresh and keeps the stored body on 304 (#115)", async () => {
    const seen: Headers[] = [];
    transport.handler = async (headers?: Headers) => {
      seen.push(headers ?? new Headers());
      return new Response(null, { status: 304, headers: { etag: '"v1"' } });
    };
    const makeEntry = () =>
      new Response("stale", {
        headers: {
          "content-type": "text/plain",
          "cache-control": "max-age=60",
          etag: '"v1"',
          "x-zl-cached-at": String(Date.now() - 60 * 60 * 1000),
        },
      });
    const puts: Response[] = [];
    (globalThis as { caches?: unknown }).caches = {
      open: async () => ({
        match: async () => makeEntry(),
        delete: async () => true,
        put: async (_req: Request, resp: Response) => void puts.push(resp),
        keys: async () => [] as Request[],
      }),
    };
    (globalThis as { self?: unknown }).self = {
      location: { origin: "https://zl.test" },
    };

    const kept: Promise<unknown>[] = [];
    const hit = await pageCacheMatch(new Request("https://e.example/p"), (p) => void kept.push(p));
    if (!hit) throw new Error("expected the stale copy to be served");
    expect(await hit.clone().text()).toBe("stale");
    expect(kept.length).toBe(1);
    await kept[0];

    /* the refresh was conditional */
    expect(seen.length).toBe(1);
    expect(seen[0].get("if-none-match")).toBe('"v1"');
    
    expect(puts.length).toBe(1);
    expect(await puts[0].clone().text()).toBe("stale");
    expect(Number(puts[0].headers.get("x-zl-cached-at"))).toBeGreaterThan(
      Date.now() - 60 * 1000,
    );
  });

  it("omits conditional headers when the stored entry has no validators (#115)", async () => {
    const seen: Headers[] = [];
    transport.handler = async (headers?: Headers) => {
      seen.push(headers ?? new Headers());
      return new Response("fresh2");
    };
    const makeEntry = () =>
      new Response("stale", {
        headers: {
          "content-type": "text/plain",
          "cache-control": "max-age=60",
          "x-zl-cached-at": String(Date.now() - 60 * 60 * 1000),
        },
      });
    const puts: Response[] = [];
    (globalThis as { caches?: unknown }).caches = {
      open: async () => ({
        match: async () => makeEntry(),
        delete: async () => true,
        put: async (_req: Request, resp: Response) => void puts.push(resp),
        keys: async () => [] as Request[],
      }),
    };
    (globalThis as { self?: unknown }).self = {
      location: { origin: "https://zl.test" },
    };

    const kept: Promise<unknown>[] = [];
    const hit = await pageCacheMatch(new Request("https://e.example/p"), (p) => void kept.push(p));
    if (!hit) throw new Error("expected the stale copy to be served");
    expect(await hit.clone().text()).toBe("stale");
    await kept[0];

    expect(seen.length).toBe(1);
    expect(seen[0].get("if-none-match")).toBeNull();
    expect(seen[0].get("if-modified-since")).toBeNull();
    
    expect(puts.length).toBe(1);
    expect(await puts[0].clone().text()).toBe("fresh2");
  });

  it("revalidates a no-cache entry before use: a 304 serves the stored body (#115)", async () => {
    const seen: Headers[] = [];
    transport.handler = async (headers?: Headers) => {
      seen.push(headers ?? new Headers());
      return new Response(null, { status: 304, headers: { etag: '"v2"' } });
    };
    const entry = () =>
      new Response("stale", {
        headers: {
          "content-type": "text/plain",
          "cache-control": "no-cache",
          etag: '"v1"',
          "x-zl-cached-at": String(Date.now()),
        },
      });
    const puts: Response[] = [];
    (globalThis as { caches?: unknown }).caches = {
      open: async () => ({
        match: async () => entry(),
        delete: async () => true,
        put: async (_req: Request, resp: Response) => void puts.push(resp),
        keys: async () => [] as Request[],
      }),
    };
    (globalThis as { self?: unknown }).self = {
      location: { origin: "https://zl.test" },
    };

    const served = await pageCacheMatch(new Request("https://e.example/p"));
    if (!served) throw new Error("expected the revalidated copy to be served");
    
    expect(seen.length).toBe(1);
    expect(seen[0].get("if-none-match")).toBe('"v1"');
    expect(await served.clone().text()).toBe("stale");
    
    expect(puts.length).toBe(1);
    expect(puts[0].headers.get("etag")).toBe('"v2"');
  });

  it("revalidates a no-cache entry before use: a 200 stores and serves the fresh view (#115)", async () => {
    transport.handler = async () =>
      new Response("fresh3", {
        headers: { "content-type": "text/plain", "cache-control": "no-cache" },
      });
    const puts: Response[] = [];
    (globalThis as { caches?: unknown }).caches = {
      open: async () => ({
        match: async () =>
          new Response("stale", {
            headers: {
              "content-type": "text/plain",
              "cache-control": "no-cache",
              "x-zl-cached-at": String(Date.now()),
            },
          }),
        delete: async () => true,
        put: async (_req: Request, resp: Response) => void puts.push(resp),
        keys: async () => [] as Request[],
      }),
    };
    (globalThis as { self?: unknown }).self = {
      location: { origin: "https://zl.test" },
    };

    const served = await pageCacheMatch(new Request("https://e.example/p"));
    if (!served) throw new Error("expected the fresh view to be served");
    expect(await served.clone().text()).toBe("fresh3");
    expect(puts.length).toBe(1);
  });

  it("bypasses to the live path when the no-cache revalidation fails (#115)", async () => {
    transport.handler = async () => {
      throw new Error("offline");
    };
    (globalThis as { caches?: unknown }).caches = {
      open: async () => ({
        match: async () =>
          new Response("stale", {
            headers: {
              "content-type": "text/plain",
              "cache-control": "no-cache",
              "x-zl-cached-at": String(Date.now()),
            },
          }),
        delete: async () => true,
        put: async () => {},
        keys: async () => [] as Request[],
      }),
    };
    
    expect(await pageCacheMatch(new Request("https://e.example/p"))).toBeNull();
  });
});


describe("pageCacheMatch Range on rewritable types (#204)", () => {
  afterEach(() => {
    delete (globalThis as { caches?: unknown }).caches;
    delete (globalThis as { self?: unknown }).self;
    transport.handler = async () => {
      await gate.promise;
      return new Response("fresh");
    };
  });

  const fakeCache = (entry: Response) => ({
    match: async () => entry,
    delete: async () => true,
    put: async () => {},
    keys: async () => [] as Request[],
  });
  const fresh = (type: string) =>
    new Response("0123456789abcdef", {
      headers: {
        "content-type": type,
        "cache-control": "max-age=60",
        "x-zl-cached-at": String(Date.now()),
      },
    });

  it("bypasses a cached HTML document on a Range request", async () => {
    (globalThis as { caches?: unknown }).caches = { open: async () => fakeCache(fresh("text/html")) };
    (globalThis as { self?: unknown }).self = { location: { origin: "https://zl.test" } };
    expect(
      await pageCacheMatch(new Request("https://e.example/p", { headers: { range: "bytes=0-1" } })),
    ).toBeNull();
  });

  it("still slices a cached media entry on a Range request", async () => {
    (globalThis as { caches?: unknown }).caches = { open: async () => fakeCache(fresh("video/mp4")) };
    (globalThis as { self?: unknown }).self = { location: { origin: "https://zl.test" } };
    const hit = await pageCacheMatch(
      new Request("https://e.example/v", { headers: { range: "bytes=0-1" } }),
    );
    if (!hit) throw new Error("expected a 206 slice");
    expect(hit.status).toBe(206);
    expect(hit.headers.get("content-range")).toBe("bytes 0-1/16");
    expect(await hit.text()).toBe("01");
  });
});

describe("page cache scope, final URL and size cap (#179, #184, #195)", () => {
  afterEach(() => {
    delete (globalThis as { caches?: unknown }).caches;
    delete (globalThis as { self?: unknown }).self;
    transport.handler = async () => {
      await gate.promise;
      return new Response("fresh");
    };
  });

  it("private and Vary: * stay uncacheable; supported Vary is storable (#179, #557)", () => {
    expect(cacheStorable(new Headers({ "cache-control": "private" }))).toBe(false);
    expect(cacheStorable(new Headers({ "cache-control": "max-age=60, private" }))).toBe(false);
    
    expect(cacheStorable(new Headers({ vary: "Cookie" }))).toBe(true);
    expect(cacheStorable(new Headers({ vary: "Accept-Encoding" }))).toBe(true);
    expect(cacheStorable(new Headers({ vary: "User-Agent" }))).toBe(true);
    expect(cacheStorable(new Headers({ vary: "Accept-Language, Origin" }))).toBe(true);
    expect(cacheStorable(new Headers({ vary: "*" }))).toBe(false);
    expect(cacheStorable(new Headers({ vary: "Accept-Language, *" }))).toBe(false);
    expect(cacheStorable(new Headers({ vary: "" }))).toBe(true);
  });

  it("rewrites a redirected entry against its stored final URL (#184)", () => {
    const hit = new Response("x", { headers: { "x-zl-final-url": "https://final.example/a" } });
    expect(cacheRewriteBase(hit, "https://orig.example/a")).toBe("https://final.example/a");
    expect(cacheRewriteBase(new Response("x"), "https://orig.example/a")).toBe(
      "https://orig.example/a",
    );
  });

  
  const navReq = (url: string): Request =>
    ({ url, headers: new Headers(), credentials: "omit", signal: undefined, mode: "navigate" } as unknown as Request);

  it("skips credential-bearing and oversized stores (#179, #195)", async () => {
    const puts: Response[] = [];
    (globalThis as { caches?: unknown }).caches = {
      open: async () => ({
        match: async () => null,
        delete: async () => true,
        put: async (_q: Request, r: Response) => void puts.push(r),
        keys: async () => [] as Request[],
      }),
    };
    (globalThis as { self?: unknown }).self = { location: { origin: "https://zl.test" } };
    const mk = (extra: Record<string, string>) =>
      new Response("body", {
        headers: { "cache-control": "max-age=60", "content-type": "text/plain", ...extra },
      });
    const auth = new Request("https://e.example/p", { headers: { authorization: "Bearer x" } });
    expect(await pageCacheStore(auth, mk({}))).toBeNull();
    expect(
      await pageCacheStore(navReq("https://e.example/p"), mk({ "content-length": String(5 * 1024 * 1024) })),
    ).toBeNull();
    expect(puts.length).toBe(0);
    const stored = await pageCacheStore(
      new Request("https://e.example/p"),
      mk({}),
      false,
      "https://final.example/a",
    );
    expect(stored).not.toBeNull();
    expect(puts[0].headers.get("x-zl-final-url")).toBe("https://final.example/a");
  });

  it("clears every entry on pageCacheClear (#179)", async () => {
    const deleted: Request[] = [];
    (globalThis as { caches?: unknown }).caches = {
      open: async () => ({
        match: async () => null,
        delete: async (q: Request) => void deleted.push(q),
        put: async () => {},
        keys: async () => [new Request("https://a"), new Request("https://b")],
      }),
    };
    await pageCacheClear();
    
    expect(deleted.length).toBe(4);
  });

  it("refresh follows the stored final URL and redirect hops (#184)", async () => {
    const dests: string[] = [];
    let call = 0;
    transport.handler = async (_headers?: Headers, dest?: string) => {
      dests.push(dest ?? "?");
      call += 1;
      if (call === 1)
        return new Response(null, {
          status: 302,
          headers: { location: "https://new-final.example/b" },
        });
      return new Response("fresh", {
        headers: { "content-type": "text/plain", "cache-control": "max-age=60" },
      });
    };
    const stored = new Response("stale", {
      headers: {
        "content-type": "text/plain",
        "cache-control": "max-age=60",
        "x-zl-cached-at": String(Date.now() - 60 * 60 * 1000),
        "x-zl-final-url": "https://old-final.example/a",
      },
    });
    const puts: Response[] = [];
    (globalThis as { caches?: unknown }).caches = {
      open: async () => ({
        match: async () => stored,
        delete: async () => true,
        put: async (_q: Request, r: Response) => void puts.push(r),
        keys: async () => [] as Request[],
      }),
    };
    (globalThis as { self?: unknown }).self = { location: { origin: "https://zl.test" } };

    const kept: Promise<unknown>[] = [];
    const hit = await pageCacheMatch(new Request("https://e.example/p"), (p) => void kept.push(p));
    if (!hit) throw new Error("expected the stale copy to be served");
    expect(await hit.clone().text()).toBe("stale");
    await kept[0];

    expect(dests[0]).toBe("https://old-final.example/a");
    expect(dests[1]).toBe("https://new-final.example/b");
    expect(puts.length).toBe(1);
    expect(puts[0].headers.get("x-zl-final-url")).toBe("https://new-final.example/b");
  });
});


describe("pageCacheMatch If-Range (#341)", () => {
  afterEach(() => {
    delete (globalThis as { caches?: unknown }).caches;
    delete (globalThis as { self?: unknown }).self;
  });

  const seed = (etag: string) => {
    const stored = new Response("abcdef", {
      headers: {
        "content-type": "text/plain",
        "cache-control": "max-age=60",
        "x-zl-cached-at": String(Date.now()),
        etag,
      },
    });
    const fake = {
      match: async () => stored,
      delete: async () => true,
      put: async () => {},
      keys: async () => [] as Request[],
    };
    (globalThis as { caches?: unknown }).caches = { open: async () => fake };
    (globalThis as { self?: unknown }).self = { location: { origin: "https://zl.test" } };
  };

  it("bypasses the cache when If-Range does not match the stored validator", async () => {
    seed('"v1"');
    const out = await pageCacheMatch(
      new Request("https://e.example/p", { headers: { range: "bytes=0-1", "if-range": '"v2"' } }),
    );
    expect(out).toBeNull();
  });

  it("slices when If-Range matches the stored validator", async () => {
    seed('"v1"');
    const out = await pageCacheMatch(
      new Request("https://e.example/p", { headers: { range: "bytes=0-1", "if-range": '"v1"' } }),
    );
    expect(out).not.toBeNull();
    expect(out!.status).toBe(206);
  });

  it("bypasses the cache on a weak request tag even though the stored etag matches modulo weakness (#468)", async () => {
    seed('"v1"');
    const out = await pageCacheMatch(
      new Request("https://e.example/p", { headers: { range: "bytes=0-1", "if-range": 'W/"v1"' } }),
    );
    expect(out).toBeNull();
  });
});


describe("If-Range strength and the empty 416 (#468, #469)", () => {
  it("ifRangeAccepts: strong tags only, exact last-modified (#468)", () => {
    expect(ifRangeAccepts('"v1"', '"v1"', null)).toBe(true);
    expect(ifRangeAccepts('W/"v1"', '"v1"', null)).toBe(false); /* weak request tag */
    expect(ifRangeAccepts('"v1"', 'W/"v1"', null)).toBe(false); /* weak stored validator */
    expect(ifRangeAccepts('"v2"', '"v1"', null)).toBe(false);
    expect(ifRangeAccepts('"v1"', null, null)).toBe(false);
    expect(ifRangeAccepts("Wed, 21 Oct 2015 07:28:00 GMT", null, "Wed, 21 Oct 2015 07:28:00 GMT")).toBe(true);
    expect(ifRangeAccepts("Wed, 21 Oct 2015 07:28:00 GMT", null, "Thu, 22 Oct 2015 07:28:00 GMT")).toBe(false);
  });

  it("the empty 416 does not advertise the stored length (#469)", async () => {
    const hit = new Response("abcdef", { headers: { "content-type": "text/plain" } });
    const out = await rangeFromEntry(hit, "bytes=100-200");
    if (!out) throw new Error("expected a 416");
    expect(out.status).toBe(416);
    expect(out.headers.get("content-range")).toBe("bytes */6");
    expect(out.headers.get("content-length")).toBeNull();
  });
});
