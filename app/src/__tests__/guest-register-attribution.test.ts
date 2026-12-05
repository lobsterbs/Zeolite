import { beforeEach, describe, expect, it, vi } from "vitest";

/* #745: register outcomes must be attributed to the requesting
   document. The kernel's own rows stay worker-global, but the
   control-plane register path answers one specific page, so its DIAG
   rows carry that page's sender trace: the scoped ring and a "this
   document" export then name the exact register step that failed
   instead of showing nothing. */

const fetchState = vi.hoisted(() => ({ status: 404, body: "" }));
const scriptFetch = vi.hoisted(() =>
  vi.fn(
    async (_dest: string, _init?: RequestInit) =>
      new Response(fetchState.body, { status: fetchState.status }),
  ),
);

vi.mock("../request", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../request")>();
  return {
    ...mod,
    ghosteryListFetch: (dest: string, init?: RequestInit) => scriptFetch(dest, init),
  };
});

import { handleControlEvent } from "../control";
import { DIAG } from "../diag";
import { establishContext } from "../vctx";
import { VCTX } from "../swstate";

const ORIGIN = "https://w.example.org";

let clientSeq = 0;
const mkPort = () => {
  const state = { posted: [] as unknown[], closed: false };
  const port = {
    postMessage: (p: unknown) => {
      if (!state.closed) state.posted.push(p);
    },
    close: () => {
      state.closed = true;
    },
    onmessage: null as ((ev: { data: unknown }) => void) | null,
  };
  return { port, state };
};

const mkEvent = (
  sourceUrl: string | null,
  msg: unknown,
  opts: { withPort?: boolean; sourceId?: string } = {},
) => {
  const { withPort = true, sourceId } = opts;
  const p = withPort ? mkPort() : null;
  const ev = {
    data: msg,
    ports: p ? [p.port] : [],
    source: sourceUrl === null ? null : { url: sourceUrl, id: sourceId ?? `c${++clientSeq}` },
    waitUntil: () => {},
  } as unknown as ExtendableMessageEvent;
  return { ev, posted: p ? p.state.posted : [], port: p?.port ?? null, portState: p?.state };
};

const stubGlobals = () => {
  vi.stubGlobal("self", {
    location: { origin: ORIGIN, host: "w.example.org", href: ORIGIN + "/sw.js" },
    registration: { scope: ORIGIN + "/", unregister: async () => {} },
    clients: { get: async () => undefined, matchAll: async () => [] },
  });
  vi.stubGlobal("fetch", async () => new Response("", { status: 200 }));
  vi.stubGlobal("caches", { keys: async () => [], delete: async () => true });
};

const mkDeps = () => ({ ready: Promise.resolve(), persistRoute: vi.fn(async () => {}) });

const registerMsg = {
  type: "zl:guestRegister",
  scriptURL: "https://x.com/sw.js",
  scope: "https://x.com/",
};

describe("#745 register outcomes are attributed to the requesting document", () => {
  beforeEach(() => {
    stubGlobals();
    fetchState.status = 404;
    fetchState.body = "";
    scriptFetch.mockClear();
  });

  it("a script-fetch rejection lands in the sender's scoped ring", async () => {
    const sid = "c745-attr-fetch";
    establishContext(VCTX, sid, "https://x.com/i/jf/onboarding/web?mode=login", "window", true);
    const ev = mkEvent(ORIGIN + "/i/jf/onboarding/web?mode=login", registerMsg, { sourceId: sid });
    await handleControlEvent(ev.ev, mkDeps());
    const reply = ev.posted[0] as { ok: boolean; error: string };
    expect(reply.ok).toBe(false);
    expect(reply.error).toMatch(/script fetch failed/);
    const scoped = DIAG.snapshot(0, sid).events;
    const rej = scoped.find((d) => d.message === "guest register rejected");
    expect(rej).toBeDefined();
    expect(rej!.clientId).toBe(sid);
    expect(rej!.traceId).toBeTruthy();
    expect(rej!.technicalReason).toContain("https://x.com/sw.js");
    expect(scoped.every((d) => d.clientId === sid)).toBe(true);
    expect(
      DIAG.snapshot(0, "c745-nobody").events.some((d) => d.message === "guest register rejected"),
    ).toBe(false);
  });

  it("a no-host rejection lands in the sender's scoped ring", async () => {
    fetchState.status = 200;
    fetchState.body = "self.x = 1;";
    const sid = "c745-attr-nohost";
    establishContext(VCTX, sid, "https://x.com/", "window", true);
    const ev = mkEvent(ORIGIN + "/", registerMsg, { sourceId: sid });
    await handleControlEvent(ev.ev, mkDeps());
    const reply = ev.posted[0] as { ok: boolean; error: string };
    expect(reply.ok).toBe(false);
    expect(reply.error).toMatch(/no guest host page connected/);
    const rej = DIAG.snapshot(0, sid).events.find((d) => d.message === "guest register rejected");
    expect(rej).toBeDefined();
    expect(rej!.clientId).toBe(sid);
    expect(rej!.technicalReason).toMatch(/reconnect unanswered/);
  });

  it("acceptance and the spawn handshake outcome are scoped to the document too", async () => {
    fetchState.status = 200;
    fetchState.body = "self.x = 1;";
    /* a live guest host page holds a control port */
    const host = mkEvent(ORIGIN + "/guest-host.html", { type: "zl:guestHost" }, { sourceId: "c745-host" });
    await handleControlEvent(host.ev, mkDeps());
    expect(host.posted[0]).toEqual({ ok: true });

    const sid = "c745-attr-spawn";
    establishContext(VCTX, sid, "https://x.com/", "window", true);
    const ev = mkEvent(ORIGIN + "/", registerMsg, { sourceId: sid });
    await handleControlEvent(ev.ev, mkDeps());
    /* confirm:true defers the reply until the host answers the spawn */
    const spawnMsg = host.portState!.posted.find(
      (m) => (m as { op?: string }).op === "spawn",
    ) as { id: number; origin: string; scope: string } | undefined;
    expect(spawnMsg).toBeDefined();
    const accepted = DIAG.snapshot(0, sid).events.find((d) => d.message === "guest register accepted");
    expect(accepted).toBeDefined();
    expect(accepted!.clientId).toBe(sid);

    /* the host reports a spawn failure: the reply and a scoped row */
    host.port!.onmessage!({
      data: {
        kind: "zl:guestSpawnFailed",
        origin: spawnMsg!.origin,
        scope: spawnMsg!.scope,
        id: spawnMsg!.id,
        error: "boom",
      },
    });
    const reply = ev.posted[0] as { ok: boolean; error: string };
    expect(reply.ok).toBe(false);
    expect(reply.error).toMatch(/spawn failed/);
    const scoped = DIAG.snapshot(0, sid).events;
    const notConfirmed = scoped.find((d) => d.message === "guest spawn not confirmed");
    expect(notConfirmed).toBeDefined();
    expect(notConfirmed!.clientId).toBe(sid);
    expect(notConfirmed!.technicalReason).toContain("boom");
  });
});
