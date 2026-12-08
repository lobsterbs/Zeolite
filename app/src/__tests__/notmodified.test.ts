import { describe, expect, it, vi } from "vitest";



vi.mock("../transport", () => ({
  currentEngine: () => "libcurl",
  wispTransport: { ready: async () => {}, fetch: async () => new Response("mock") },
}));

import { surfaceNotModified } from "../request";

describe("surfaceNotModified (#96 not-modified conversion)", () => {
  it("answers 200, never 304", () => {
    const h = new Headers({ etag: '"v1"' });
    expect(surfaceNotModified(h).status).toBe(200);
  });

  it("marks the conversion with x-zl-not-modified: 1", () => {
    const r = surfaceNotModified(new Headers({ etag: '"v1"' }));
    expect(r.headers.get("x-zl-not-modified")).toBe("1");
  });

  it("preserves validator headers (etag) so consumers stay honest", () => {
    const r = surfaceNotModified(new Headers({ etag: '"v1"', "cache-control": "max-age=60" }));
    expect(r.headers.get("etag")).toBe('"v1"');
    expect(r.headers.get("cache-control")).toBe("max-age=60");
  });

  it("does not mutate the caller's header set", () => {
    const h = new Headers({ etag: '"v1"' });
    surfaceNotModified(h);
    expect(h.get("x-zl-not-modified")).toBeNull();
  });

  it("carries a null body (no stored copy exists to splice)", async () => {
    const r = surfaceNotModified(new Headers({ etag: '"v1"' }));
    expect(r.body).toBeNull();
    expect(await r.text()).toBe("");
  });
});
