import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../transport", () => ({
  currentEngine: () => "libcurl",
  wispTransport: { ready: async () => {} },
  altRegister: () => {},
  altConfigured: () => false,
}));

vi.mock("../ws-runtime", () => ({
  wsBridge: {
    open: () => {},
    closeAll: () => {},
  },
}));

import { handleControlEvent } from "../control";
import {
  NETLOG_RAW_ACK,
  NETLOG_RAW_WAIT_MS,
  armNetlogRaw,
  disableNetlogRaw,
  enableNetlogRaw,
  netLogAnnotateRespBody,
  netLogCursor,
  netLogPush,
  netLogSince,
  netlogRawEnabled,
  netlogRawStatus,
  resetNetlogRawForTests,
} from "../netlog";
import { privacyResetForTests, setStrictPrivacy } from "../privacy";

const ORIGIN = "https://w.example.org";

const readOnce = (rel: string, marker: string, path: string): void => {
  const text = readFileSync(new URL(rel, import.meta.url), "utf8");
  const hits = text.split(marker).length - 1;
  if (hits !== 1)
    throw new Error(path + ": expected marker once, found " + hits + ": " + marker);
};

const mkEvent = (sourceUrl: string, msg: unknown) => {
  const posted: unknown[] = [];
  const ev = {
    data: msg,
    ports: [{ postMessage: (p: unknown) => posted.push(p), close: () => {} }],
    source: { url: sourceUrl, id: "c1" },
    waitUntil: () => {},
  } as unknown as ExtendableMessageEvent;
  return { ev, posted };
};

const hostEvent = (msg: unknown) => mkEvent(ORIGIN + "/", msg);
const pageEvent = (msg: unknown) => mkEvent(ORIGIN + "/j/abc", msg);

const deps = { ready: Promise.resolve(), persistRoute: async () => {} };

const stubSelf = () =>
  vi.stubGlobal("self", {
    location: { origin: ORIGIN, host: "w.example.org", href: ORIGIN + "/sw.js" },
    registration: { scope: ORIGIN + "/" },
    clients: { get: async () => undefined, matchAll: async () => [] },
  });

describe("raw netlog body mode gate", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetNetlogRawForTests();
  });
  afterEach(() => {
    resetNetlogRawForTests();
    vi.useRealTimers();
  });

  const pushSecretRow = () => {
    const before = netLogCursor();
    netLogPush({
      method: "POST",
      path: "/zl/aGk",
      dest: "https://x.example/api",
      status: 200,
      ms: 5,
      bytes: 3,
      rtype: "FETCH",
      traceId: "zl-trawtest-1a",
      detail: {
        internalUrl: "/zl/aGk",
        ttfb: 5,
        reqHeaders: { cookie: "session=topsecret" },
        requestBody: "password=hunter2",
        respBody: "token=998877",
      },
    });
    return before;
  };

  it("is off by default and redacts bodies and headers on read", () => {
    expect(netlogRawEnabled()).toBe(false);
    const before = pushSecretRow();
    const row = netLogSince(before)[0]!;
    expect(row.detail!.requestBody).toBe("password=[redacted]");
    expect(row.detail!.respBody).toBe("token=[redacted]");
    expect(row.detail!.reqHeaders!.cookie).toBe("[redacted]");
  });

  it("refuses enable without arming and with a wrong ack phrase", () => {
    expect(enableNetlogRaw(NETLOG_RAW_ACK).ok).toBe(false);
    armNetlogRaw();
    expect(enableNetlogRaw("nope").ok).toBe(false);
    expect(netlogRawEnabled()).toBe(false);
  });

  it("enforces the forced wait between arm and enable", () => {
    armNetlogRaw();
    expect(enableNetlogRaw(NETLOG_RAW_ACK).ok).toBe(false);
    expect(netlogRawStatus().remainingMs).toBe(NETLOG_RAW_WAIT_MS);
    vi.setSystemTime(Date.now() + NETLOG_RAW_WAIT_MS - 1);
    expect(enableNetlogRaw(NETLOG_RAW_ACK).ok).toBe(false);
    vi.setSystemTime(Date.now() + 2);
    expect(enableNetlogRaw(NETLOG_RAW_ACK)).toEqual({ ok: true });
    expect(netlogRawEnabled()).toBe(true);
    expect(netlogRawStatus()).toMatchObject({ armed: true, remainingMs: 0 });
  });

  it("serves entries unsanitized while armed, redacts again after disable", () => {
    armNetlogRaw();
    vi.setSystemTime(Date.now() + NETLOG_RAW_WAIT_MS + 1);
    expect(enableNetlogRaw(NETLOG_RAW_ACK).ok).toBe(true);
    const before = pushSecretRow();
    const raw = netLogSince(before)[0]!;
    expect(raw.detail!.requestBody).toBe("password=hunter2");
    expect(raw.detail!.respBody).toBe("token=998877");
    expect(raw.detail!.reqHeaders!.cookie).toBe("session=topsecret");
    disableNetlogRaw();
    const red = netLogSince(before)[0]!;
    expect(red.detail!.requestBody).toBe("password=[redacted]");
    expect(red.detail!.respBody).toBe("token=[redacted]");
    expect(red.detail!.reqHeaders!.cookie).toBe("[redacted]");
  });

  it("annotates a response body onto the matching trace row only", () => {
    const before = netLogCursor();
    netLogPush({
      method: "GET", path: "/zl/aGk", dest: "https://x.example/", status: 200, ms: 1, bytes: 1,
      rtype: "FETCH", traceId: "zl-trawann-2b",
      detail: { internalUrl: "/zl/aGk", ttfb: 1 },
    });
    netLogAnnotateRespBody("zl-trawann-2b", "hello body");
    netLogAnnotateRespBody("zl-tmissing-9z", "dropped");
    const rows = netLogSince(before);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.detail!.respBody).toBe("hello body");
  });

  it("source contract: the gate seams stay pinned", () => {
    readOnce("../netlog.ts", "export const NETLOG_RAW_WAIT_MS = 5000;", "netlog.ts");
    readOnce("../netlog.ts", "if (rawMode) return e;", "netlog.ts");
    readOnce("../netlog.ts", "export function netLogAnnotateRespBody(traceId: string, body: string): void {", "netlog.ts");
    readOnce("../request.ts", "if (hopBody != null && (bodyCaptureEnabled() || netlogRawEnabled())) {", "request.ts");
    readOnce("../request.ts", "void captureErrorBodyPrefix(capBranch, NETLOG_RESP_BODY_CAP)", "request.ts");
    readOnce("../control.ts", "if (msg.netlogRawArm === true) armNetlogRaw();", "control.ts");
    readOnce("../control.ts", "const armed = enableNetlogRaw(", "control.ts");
  });
});

describe("raw netlog body mode control surface", () => {
  beforeEach(() => {
    stubSelf();
    resetNetlogRawForTests();
    privacyResetForTests();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    resetNetlogRawForTests();
    privacyResetForTests();
  });

  it("proxied pages cannot even reach zl:config", async () => {
    const ev = pageEvent({ type: "zl:config", netlogRaw: true, netlogRawAck: NETLOG_RAW_ACK });
    await handleControlEvent(ev.ev, deps);
    expect(ev.posted[0]).toMatchObject({ ok: false, error: "host-only control message" });
    expect(netlogRawEnabled()).toBe(false);
  });

  it("host zl:config refuses enable before arm and before the wait", async () => {
    const a = hostEvent({ type: "zl:config", netlogRaw: true, netlogRawAck: NETLOG_RAW_ACK });
    await handleControlEvent(a.ev, deps);
    expect(a.posted[0]).toMatchObject({ ok: false });
    expect(netlogRawEnabled()).toBe(false);

    const b = hostEvent({ type: "zl:config", netlogRawArm: true });
    await handleControlEvent(b.ev, deps);
    expect(b.posted[0]).toMatchObject({ ok: true });
    expect((b.posted[0] as any).netlogRaw.armed).toBe(false);

    const c = hostEvent({ type: "zl:config", netlogRaw: true, netlogRawAck: NETLOG_RAW_ACK });
    await handleControlEvent(c.ev, deps);
    expect(c.posted[0]).toMatchObject({ ok: false });
    expect((c.posted[0] as any).netlogRaw.remainingMs).toBeGreaterThan(0);
    expect(netlogRawEnabled()).toBe(false);
  });

  it("host zl:config enables after the forced wait and reports it", async () => {
    const a = hostEvent({ type: "zl:config", netlogRawArm: true });
    await handleControlEvent(a.ev, deps);
    expect(a.posted[0]).toMatchObject({ ok: true });
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + NETLOG_RAW_WAIT_MS + 1000);
    const b = hostEvent({ type: "zl:config", netlogRaw: true, netlogRawAck: NETLOG_RAW_ACK });
    await handleControlEvent(b.ev, deps);
    nowSpy.mockRestore();
    expect(b.posted[0]).toMatchObject({ ok: true });
    expect((b.posted[0] as any).netlogRaw).toMatchObject({ armed: true, remainingMs: 0 });
    expect(netlogRawEnabled()).toBe(true);

    const d = hostEvent({ type: "zl:config", netlogRaw: false });
    await handleControlEvent(d.ev, deps);
    expect(d.posted[0]).toMatchObject({ ok: true });
    expect((d.posted[0] as any).netlogRaw.armed).toBe(false);
    expect(netlogRawEnabled()).toBe(false);
  });

  it("refuses raw mode under strict privacy", async () => {
    setStrictPrivacy(true);
    const a = hostEvent({ type: "zl:config", netlogRawArm: true });
    await handleControlEvent(a.ev, deps);
    const b = hostEvent({ type: "zl:config", netlogRaw: true, netlogRawAck: NETLOG_RAW_ACK });
    await handleControlEvent(b.ev, deps);
    expect(b.posted[0]).toMatchObject({ ok: false });
    expect(String((b.posted[0] as any).error)).toContain("strict privacy");
    expect(netlogRawEnabled()).toBe(false);
  });
});
