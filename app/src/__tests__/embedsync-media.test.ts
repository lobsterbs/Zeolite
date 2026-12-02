import { afterEach, describe, expect, it, vi } from "vitest";
import { applyVloc } from "../bootstrap/vloc";
import { applyEmbedSync } from "../bootstrap/embedsync";

const ENGINE = "https://engine.host";
const ENTRY = "/j/abc123";
const EMBEDDER = "https://app.example";

/* Fake media element: pause/play are recorded and flip paused like
   the real element, so the resume filter (only what the handler
   itself paused) is driven through the handler state, not mocks
   of its internals. */
function makeMedia(playing: boolean, ended = false) {
  return {
    paused: !playing,
    ended,
    pauseCalls: 0,
    playCalls: 0,
    pause() { this.pauseCalls++; this.paused = true; },
    play() { this.playCalls++; this.paused = false; return Promise.resolve(); },
  };
}

/* The embedsync.test.ts makeWin shape plus a document whose
   querySelectorAll answers the fake media elements. */
function makeWin(href: string, medias: unknown[]) {
  const state = { href };
  const nat = {
    get href() { return state.href; },
    get hash() { return new URL(state.href).hash; },
    set hash(v: string) { const u = new URL(state.href); u.hash = v; state.href = u.href; },
    get origin() { return new URL(state.href).origin; },
    assign(u: string) { state.href = new URL(u, state.href).href; },
    replace(u: string) { state.href = new URL(u, state.href).href; },
    reload() { /* no-op */ },
  };
  const hist = {
    pushState(_s: unknown, _t: string, u?: string | null) { if (u != null) state.href = new URL(u, state.href).href; },
    replaceState(_s: unknown, _t: string, u?: string | null) { if (u != null) state.href = new URL(u, state.href).href; },
  };
  const listeners: Record<string, Array<(ev: unknown) => void>> = {};
  const w: Record<string, unknown> = {
    location: nat,
    history: hist,
    addEventListener(t2: string, fn: (ev: unknown) => void) { (listeners[t2] ?? (listeners[t2] = [])).push(fn); },
    document: {
      title: "Example Domain",
      querySelectorAll(sel: string) { return sel === "video, audio" ? medias : []; },
    },
  };
  return { w, listeners };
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

const tick = () => new Promise((r) => setTimeout(r, 20));

async function handshake(medias: unknown[]) {
  const { w, listeners } = makeWin(ENGINE + ENTRY, medias);
  const parent = { postMessage: vi.fn() };
  w.parent = parent;
  const { calls } = stubController();
  applyVloc(w, "/one");
  applyEmbedSync(w);
  const port2 = (calls[0][1] as Array<{ postMessage: (m: unknown) => void }>)[0];
  port2.postMessage({ ok: true, origin: EMBEDDER, url: "https://site.example/one" });
  await tick();
  const onMsg = listeners["message"][listeners["message"].length - 1];
  return { onMsg, parent };
}

describe("embedder media pause (NavRail view switch)", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("pauses every playing element and resumes only what it paused", async () => {
    const playing = makeMedia(true);
    const alreadyPaused = makeMedia(false);
    const { onMsg, parent } = await handshake([playing, alreadyPaused]);
    onMsg({ origin: EMBEDDER, source: parent, data: { lb: "mediaState", data: { paused: true } } });
    expect(playing.pauseCalls).toBe(1);
    expect(alreadyPaused.pauseCalls).toBe(0);
    onMsg({ origin: EMBEDDER, source: parent, data: { lb: "mediaState", data: { paused: false } } });
    expect(playing.playCalls).toBe(1);
    expect(alreadyPaused.playCalls).toBe(0);
  });

  it("ignores mediaState from a foreign source or a non-boolean payload", async () => {
    const playing = makeMedia(true);
    const { onMsg, parent } = await handshake([playing]);
    onMsg({ origin: "https://evil.example", source: parent, data: { lb: "mediaState", data: { paused: true } } });
    onMsg({ origin: EMBEDDER, source: {}, data: { lb: "mediaState", data: { paused: true } } });
    onMsg({ origin: EMBEDDER, source: parent, data: { lb: "mediaState", data: { paused: "yes" } } });
    expect(playing.pauseCalls).toBe(0);
  });

  it("does not resume an element that ended while away", async () => {
    const playing = makeMedia(true);
    const { onMsg, parent } = await handshake([playing]);
    onMsg({ origin: EMBEDDER, source: parent, data: { lb: "mediaState", data: { paused: true } } });
    playing.ended = true;
    onMsg({ origin: EMBEDDER, source: parent, data: { lb: "mediaState", data: { paused: false } } });
    expect(playing.playCalls).toBe(0);
  });

  it("still routes popupState after the mediaState branch", async () => {
    const playing = makeMedia(true);
    const { onMsg, parent } = await handshake([playing]);
    onMsg({ origin: EMBEDDER, source: parent, data: { lb: "popupState", data: { pid: "nope", closed: true } } });
    expect(playing.pauseCalls).toBe(0);
  });
});