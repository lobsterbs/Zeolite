import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";



const transportMock = vi.hoisted(() => ({ calls: 0, urls: [] as string[] }));

vi.mock("../transport", () => ({
  currentEngine: () => "libcurl",
  wispTransport: {
    ready: async () => {},
    fetch: async (url: string) => {
      transportMock.calls++;
      transportMock.urls.push(url);
      return new Response("mock", { headers: { "content-type": "text/plain" } });
    },
  },
}));

import { handleFetch, routeReady } from "../request";
import { b64uEncode, encodeDestLegacy, setRouteKey, setScheme } from "../codec";
import { DIAG } from "../diag";

const ORIGIN = "https://engine.example";
const DEST = "https://site.example/x?y=1";
const hang = (): Promise<never> => new Promise(() => {});

beforeEach(async () => {
  
  await routeReady;
  setScheme("/j/");
  setRouteKey(b64uEncode(new Uint8Array(16).map((_, i) => i + 32)));
  transportMock.calls = 0;
  transportMock.urls = [];
  vi.stubGlobal("self", {
    location: { origin: ORIGIN },
    registration: { scope: ORIGIN + "/" },
    clients: { get: async () => null },
  });
  
  vi.stubGlobal("caches", {
    delete: async () => true,
    open: async () => ({
      match: (k: unknown) => (String(k).includes("profiles") ? hang() : Promise.resolve(undefined)),
      put: async () => true,
    }),
  });
});

const mkEvent = (routeUrl: string) => {
  const armed: Promise<Response>[] = [];
  const ev = {
    request: {
      url: routeUrl,
      method: "GET",
      mode: "navigate",
      destination: "document",
      credentials: "same-origin",
      referrer: "",
      body: null,
      headers: new Headers(),
    },
    clientId: "c-1",
    resultingClientId: "c-1-new",
    respondWith: (p: Promise<Response>) => void armed.push(p),
    waitUntil: () => {},
  } as unknown as FetchEvent;
  return { ev, armed };
};

describe("jar-profile restore is bounded in the fetch gate", () => {
  it(
    "serves a navigation when the profile snapshot read never settles",
    async () => {
      const { ev, armed } = mkEvent(ORIGIN + encodeDestLegacy(DEST));
      handleFetch(ev);
      
      const served = await armed[0]!;

      expect(served.status).toBe(200);
      expect(transportMock.calls).toBe(1);
      expect(transportMock.urls[0]).toBe(DEST);
      expect(DIAG.snapshot(0).events.some((e) => e.message.includes("jar profile restore"))).toBe(true);
    },
    20000,
  );
});
