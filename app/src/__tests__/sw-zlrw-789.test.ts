/* Issue #789: the /zl-rw/ sentinel-rewrite route (zlrw.ts, armed at
   the top of sw.ts's fetch listener). The page-side docwrite hook
   (bootstrap/navguard.ts) POSTs each inline or blob:/data: script body
   of a docwrite'd subframe realm here and expects the body back with
   bare top/parent reads renamed to __zlAnc. Contract pinned here:
   non-/zl-rw/ and foreign requests are left alone, POST-only (404
   otherwise, with a netlog row), body cap (413 over JS_BODY_CAP),
   unreadable body 400, 200 text/javascript no-store under the cap,
   sentinel rename when the rewriter exports it, and fail-closed
   verbatim pass-through when the rewriter has no sentinel export or
   cannot init - never a rejected respondWith. The rewriter seam is
   mocked so the rename branch is deterministic in every environment:
   under vitest the wasm asset cannot be instantiated (the fetch shim
   serves the .wasm as text/javascript), so the real rewriter always
   fails here and only the mock can exercise the rename. */

import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../transport", () => ({
  currentEngine: () => "libcurl",
  wispTransport: {
    ready: async () => {},
    fetch: async () => new Response("mock", { headers: { "content-type": "text/plain" } }),
  },
}));

/* Controllable rewriter seam: zlrw.ts calls rewriter() from
   ../transform; each test picks the module (or the init failure). */
const mockRwCtl = vi.hoisted(() => ({ mod: null as unknown, err: null as unknown }));
vi.mock("../transform", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../transform")>();
  return {
    ...orig,
    rewriter: async () => {
      if (mockRwCtl.err) throw mockRwCtl.err;
      return mockRwCtl.mod;
    },
  };
});

import { zlRwArm } from "../zlrw";
import { netLogCursor, netLogSince } from "../netlog";

const ORIGIN = "https://w.example.org";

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

/* The sentinel rename exactly the way the wasm rewriteGlobalsSentinel
   performs it on bare top. reads. */
const sentinel = (js: string): string => js.split("top.").join("__zlAnc.");

describe("zlRwArm /zl-rw/ sentinel rewrite route (#789)", () => {
  beforeEach(() => {
    mockRwCtl.mod = null;
    mockRwCtl.err = null;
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

  it("renames bare top reads through the sentinel export and answers 200 text/javascript no-store", async () => {
    mockRwCtl.mod = { rewriteGlobalsSentinel: sentinel };
    const body = "top.currentResolve(results); window.onerror = top.currentReject;";
    const { ev, armed } = mkEvent(post(body));
    expect(zlRwArm(ev, null)).toBe(true);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toContain("text/javascript");
    expect(served.headers.get("cache-control")).toBe("no-store");
    const text = await served.text();
    expect(text).toContain("__zlAnc.currentResolve");
    expect(text).toContain("__zlAnc.currentReject");
    expect(text).not.toContain("top.currentResolve");
    expect(text).not.toContain("top.currentReject");
  });

  it("fails closed to the verbatim input body when the rewriter exports no sentinel", async () => {
    mockRwCtl.mod = {};
    const body = "top.currentResolve(1);";
    const { ev, armed } = mkEvent(post(body));
    zlRwArm(ev, null);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    expect(await served.text()).toBe(body);
  });

  it("fails closed to the verbatim input body when the rewriter cannot init", async () => {
    mockRwCtl.err = new Error("no wasm asset");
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
