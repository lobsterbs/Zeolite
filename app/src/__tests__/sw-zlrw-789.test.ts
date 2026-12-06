/* Issue #789: the /zl-rw/ sentinel-rewrite route (zlrw.ts, armed at
   the top of sw.ts's fetch listener). The page-side docwrite hook
   (bootstrap/navguard.ts) POSTs each inline or blob:/data: script body
   of a docwrite'd subframe realm here and expects the body back with
   bare top/parent reads renamed to __zlAnc. Contract pinned here:
   non-/zl-rw/ and foreign requests are left alone, POST-only (404
   otherwise, with a netlog row), body cap (413 over JS_BODY_CAP), 200
   text/javascript under the cap, and fail-closed pass-through of the
   input when the rewriter has no sentinel export (the CI wasm stub) or
   fails to init. */

import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../transport", () => ({
  currentEngine: () => "libcurl",
  wispTransport: {
    ready: async () => {},
    fetch: async () => new Response("mock", { headers: { "content-type": "text/plain" } }),
  },
}));

import { zlRwArm } from "../zlrw";
import { netLogCursor, netLogSince } from "../netlog";

const ORIGIN = "https://w.example.org";
let origFetch: typeof fetch;

const mkEvent = (req: Request) => {
  const armed: Promise<Response>[] = [];
  const ev = {
    request: req,
    clientId: "c-rw-1",
    resultingClientId: "c-rw-1",
    respondWith: (p: Promise<Response>) => void armed.push(p),
    waitUntil: () => {},
  } as unknown as FetchEvent;
  return { ev, armed };
};

const post = (body: string, method = "POST") =>
  new Request(ORIGIN + "/zl-rw/", {
    method,
    body: method === "POST" ? body : undefined,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });

describe("zlRwArm /zl-rw/ sentinel rewrite route (#789)", () => {
  beforeEach(() => {
    origFetch = globalThis.fetch;
    vi.stubGlobal("self", {
      location: { origin: ORIGIN, href: ORIGIN + "/sw.js" },
      registration: { scope: ORIGIN + "/" },
      clients: { get: async () => null },
    });
    vi.stubGlobal("caches", {
      open: async () => {
        throw new Error("no cache storage");
      },
    });
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    vi.unstubAllGlobals();
  });

  it("ignores foreign and non-/zl-rw/ requests without arming", () => {
    const a = mkEvent(new Request("https://other.example/zl-rw/", { method: "POST", body: "x" }));
    expect(zlRwArm(a.ev, null)).toBe(false);
    expect(a.armed).toHaveLength(0);
    const b = mkEvent(new Request(ORIGIN + "/zl-bw/", { method: "POST", body: "x" }));
    expect(zlRwArm(b.ev, null)).toBe(false);
    expect(b.armed).toHaveLength(0);
  });

  it("rejects a GET with 404 and leaves a netlog row naming the stage", async () => {
    const before = netLogCursor();
    const { ev, armed } = mkEvent(post("", "GET"));
    expect(zlRwArm(ev, null)).toBe(true);
    expect(armed).toHaveLength(1);
    const served = await armed[0]!;
    expect(served.status).toBe(404);
    const rows = netLogSince(before);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      verdict: "engine: pre-dispatch failure: sentinel rewrite",
      status: 404,
      path: "/zl-rw/",
    });
  });

  it("answers a POST under the cap with 200 text/javascript and the (possibly sentinel-renamed) body", async () => {
    const body = "top.currentResolve(results); window.onerror = top.currentReject;";
    const { ev, armed } = mkEvent(post(body));
    expect(zlRwArm(ev, null)).toBe(true);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toContain("text/javascript");
    expect(served.headers.get("cache-control")).toBe("no-store");
    const text = await served.text();
    if ((globalThis as { __ZL_WASM_STUB__?: boolean }).__ZL_WASM_STUB__) {
      /* wasm glue absent (local sandbox): no sentinel export, fail-closed
         pass-through of the input body. */
      expect(text).toBe(body);
    } else {
      /* real glue: the sentinel variant renamed the bare top reads */
      expect(text).toContain("__zlAnc.currentResolve");
      expect(text).not.toContain("top.currentResolve");
    }
  });

  it("fails closed to the input body when the rewriter cannot init", async () => {
    globalThis.fetch = (async () => {
      throw new Error("no wasm asset");
    }) as typeof fetch;
    const body = "top.currentResolve(1);";
    const { ev, armed } = mkEvent(post(body));
    zlRwArm(ev, null);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    expect(await served.text()).toBe(body);
  });

  it("answers an over-cap POST with 413", async () => {
    const big = "x".repeat(8 * 1024 * 1024 + 1);
    const { ev, armed } = mkEvent(post(big));
    zlRwArm(ev, null);
    const served = await armed[0]!;
    expect(served.status).toBe(413);
  });

  it("answers an unreadable body with 400, never a rejected respondWith", async () => {
    /* A hand-rolled stub whose body read rejects, like a stream that
       dies mid-POST. */
    const broken = {
      url: ORIGIN + "/zl-rw/",
      method: "POST",
      mode: "cors",
      destination: "",
      credentials: "same-origin",
      referrer: "",
      headers: new Headers({ "content-type": "text/plain" }),
      signal: new AbortController().signal,
      arrayBuffer: () => Promise.reject(new Error("body gone")),
    } as unknown as Request;
    const { ev, armed } = mkEvent(broken);
    zlRwArm(ev, null);
    const served = await armed[0]!;
    expect(served.status).toBe(400);
  });
});
