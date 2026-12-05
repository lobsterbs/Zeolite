import { afterEach, describe, expect, it, vi } from "vitest";
import { applyEmbedSync } from "../bootstrap/embedsync";

const ENGINE = "https://engine.host";
const ENTRY = "/j/abc123";

function makeWin(iconHref: string) {
  const listeners: Record<string, Array<() => void>> = {};
  const w: Record<string, unknown> = {
    location: { href: ENGINE + ENTRY, origin: ENGINE },
    history: {},
    addEventListener(t: string, fn: () => void) { (listeners[t] ??= []).push(fn); },
    document: {
      title: "DuckDuckGo",
      readyState: "complete",
      querySelector: (sel: string) =>
        sel === 'link[rel~="icon"]' ? { href: iconHref } : null,
    },
  };
  return { w, fire: (t: string) => (listeners[t] ?? []).forEach((f) => f()) };
}

function stubController() {
  const calls: Array<[unknown, unknown[]]> = [];
  vi.stubGlobal("navigator", {
    serviceWorker: {
      controller: { postMessage: (m: unknown, tr?: unknown[]) => { calls.push([m, tr ?? []]); } },
    },
  });
  return { calls };
}

const tick = () => new Promise((r) => setTimeout(r, 30));

async function register(w: Record<string, unknown>, calls: Array<[unknown, unknown[]]>) {
  applyEmbedSync(w);
  const port = (calls[0][1] as Array<{ postMessage: (m: unknown) => void }>)[0];
  port.postMessage({ ok: true, origin: "https://app.example", url: "https://duckduckgo.com/", clientId: "c1" });
  await tick();
}

function navsOf(parent: { postMessage: ReturnType<typeof vi.fn> }) {
  return parent.postMessage.mock.calls
    .map((c) => c[0])
    .filter((m) => m && (m as { lb?: string }).lb === "nav") as Array<{ lb: string; data: Record<string, unknown> }>;
}

describe("embedsync favicon bytes (shell icon)", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("fetches the engine-routed icon in-pane and re-emits nav with faviconBytes", async () => {
    const iconHref = ENGINE + "/j/icon-tok/favicon.ico";
    const { w } = makeWin(iconHref);
    const parent = { postMessage: vi.fn() };
    w.parent = parent;
    const { calls } = stubController();
    const bytes = new Uint8Array([0x00, 0x01, 0x02, 0x03]).buffer;
    const fetchMock = vi.fn(async (_href: unknown, _opts?: RequestInit) => ({
      ok: true,
      status: 200,
      headers: { get: (h: string) => (h === "content-type" ? "image/x-icon; charset=binary" : null) },
      arrayBuffer: async () => bytes,
    }));
    vi.stubGlobal("fetch", fetchMock);
    await register(w, calls);
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(iconHref);
    expect(fetchMock.mock.calls[0][1]?.credentials).toBe("omit");
    const navs = navsOf(parent);
    expect(navs.length).toBeGreaterThanOrEqual(2);
    const last = navs[navs.length - 1];
    expect(last.data.url).toBe("https://duckduckgo.com/");
    expect(last.data.favicon).toBe(iconHref);
    expect(last.data.faviconMime).toBe("image/x-icon");
    expect(last.data.faviconBytes).toBe(bytes);
    expect(last.data.faviconBytes instanceof ArrayBuffer).toBe(true);
    /* the first nav went out without bytes (icon still in flight) */
    expect(navs[0].data.faviconBytes).toBeUndefined();
  });

  it("attaches no bytes when the icon fetch fails and never retries", async () => {
    const iconHref = ENGINE + "/j/icon-tok/favicon.ico";
    const { w, fire } = makeWin(iconHref);
    const parent = { postMessage: vi.fn() };
    w.parent = parent;
    const { calls } = stubController();
    const fetchMock = vi.fn(async (_href: unknown, _opts?: RequestInit) => ({
      ok: false, status: 404,
      headers: { get: () => null },
      arrayBuffer: async () => new ArrayBuffer(0),
    }));
    vi.stubGlobal("fetch", fetchMock);
    await register(w, calls);
    await tick();
    fire("load");
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    for (const n of navsOf(parent)) expect(n.data.faviconBytes).toBeUndefined();
  });

  it("rejects a non-image content type", async () => {
    const iconHref = ENGINE + "/j/icon-tok/favicon.ico";
    const { w } = makeWin(iconHref);
    const parent = { postMessage: vi.fn() };
    w.parent = parent;
    const { calls } = stubController();
    const fetchMock = vi.fn(async (_href: unknown, _opts?: RequestInit) => ({
      ok: true, status: 200,
      headers: { get: (h: string) => (h === "content-type" ? "text/html" : null) },
      arrayBuffer: async () => new TextEncoder().encode("<html>").buffer as ArrayBuffer,
    }));
    vi.stubGlobal("fetch", fetchMock);
    await register(w, calls);
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    for (const n of navsOf(parent)) {
      expect(n.data.faviconBytes).toBeUndefined();
      expect(n.data.faviconMime).toBeUndefined();
    }
  });
});
