import { beforeEach, describe, expect, it, vi } from "vitest";

/* #745: the guest register script fetch must carry the browser-
   shaped headers every engine subresource carries. x.com's edge
   bot-scores a bare wisp request (403, empty body), the guest
   registration rejects, and the onboarding boot reload-loops on
   a blank form. The spy stands in for ghosteryListFetch only; the
   rest of ../request stays real. */
const scriptFetch = vi.hoisted(() =>
  vi.fn(async (_dest: string, _init?: RequestInit) => new Response("self.x = 1;", { status: 200 })),);

vi.mock("../request", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../request")>();
  return {
    ...mod,
    ghosteryListFetch: (dest: string, init?: RequestInit) => scriptFetch(dest, init),
  };
});

import { guestScriptFetchHeaders, handleControlEvent } from "../control";
import { establishContext } from "../vctx";
import { setFingerprint, VCTX } from "../swstate";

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
  const waits: Promise<unknown>[] = [];
  const ev = {
    data: msg,
    ports: p ? [p.port] : [],
    source: sourceUrl === null ? null : { url: sourceUrl, id: sourceId ?? `c${++clientSeq}` },
    waitUntil: (pr: Promise<unknown>) => {
      waits.push(pr);
    },
  } as unknown as ExtendableMessageEvent;
  return { ev, posted: p ? p.state.posted : [] };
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

describe("#745 guest script fetch carries browser-shaped headers", () => {
  beforeEach(() => {
    stubGlobals();
    scriptFetch.mockClear();
    setFingerprint(null);
  });

  it("zl:guestRegister fetches the script with a user-agent and the same-origin sec-fetch trio", async () => {
    const sid = "c745-hdr";
    establishContext(VCTX, sid, "https://x.com/i/jf/onboarding/web?mode=login", "window", true);
    const ev = mkEvent(
      ORIGIN + "/i/jf/onboarding/web?mode=login",
      {
        type: "zl:guestRegister",
        scriptURL: "https://x.com/sw.js",
        scope: "https://x.com/",
      },
      { sourceId: sid },
    );
    await handleControlEvent(ev.ev, mkDeps());
    expect(scriptFetch).toHaveBeenCalledTimes(1);
    const [dest, init] = scriptFetch.mock.calls[0];
    expect(dest).toBe("https://x.com/sw.js");
    const h = new Headers(init?.headers);
    expect(h.get("user-agent")).toBeTruthy();
    expect(h.get("accept")).toBe("*/*");
    expect(h.get("sec-fetch-dest")).toBe("script");
    expect(h.get("sec-fetch-mode")).toBe("same-origin");
    expect(h.get("sec-fetch-site")).toBe("same-origin");
  });

  it("the persona user-agent and languages win when a profile is active", () => {
    const ua =
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";
    expect(setFingerprint({ userAgent: ua, languages: ["nb-NO", "en-US"] }).ok).toBe(true);
    const h = guestScriptFetchHeaders();
    expect(h.get("user-agent")).toBe(ua);
    expect(h.get("accept-language")).toBe("nb-NO,en-US;q=0.9");
    setFingerprint(null);
  });

  it("without a persona the physical worker user-agent is the wire truth", () => {
    const h = guestScriptFetchHeaders();
    expect(h.get("user-agent")).toBe(navigator.userAgent);
    expect(h.get("accept-language")).toBe("en-US,en;q=0.9");
  });
});